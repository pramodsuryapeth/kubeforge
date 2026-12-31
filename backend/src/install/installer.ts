import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import catalog from './catalog.ts';
import mod_9 from './crypto.ts';
import drivers from './drivers.ts';
import detailCache from './detailCache.ts';
import portHolders from './portHolders.ts';
import preflight from './preflight.ts';
import harness from '../services/repairHarness.ts';
import rebootWaiter from '../services/rebootWaiter.ts';
const { derivePassphrase, encryptCbc, decrypt } = mod_9;
const MAX_FIX_ATTEMPTS = 3;
const running = new Set();

interface Diagnosis {
  root_cause?: string;
  explanation?: string;
  matched_id?: string;
  matched_knowledge?: unknown[];
  confidence?: number;
  risk_level?: string;
  remediation_plan?: Array<{ action?: string; description?: string; command?: string | null }>;
  [key: string]: unknown;
}

interface InstallMeta {
  software?: string;
  label?: string;
  state?: string;
  attempts?: number;
  createdAt?: string;
  completedAt?: string | null;
  command?: string;
  lastError?: string | null;
  pendingFix?: { diagnosis?: Diagnosis; reason?: string; commands?: unknown[]; manualPrompt?: unknown } | null;
  portPrompt?: { fields?: Array<{ value?: unknown }>; matchedId?: string | null; ports?: number[]; preflight?: boolean } | null;
  manualPrompt?: { external?: boolean; title?: string; id?: string; matchedId?: string; inspection?: unknown[] } | null;
  alreadyInstalled?: boolean;
  accounts?: Array<{ label?: string; username?: string; database?: string | null }>;
  uninstallFailed?: boolean;
  [key: string]: unknown;
}

const passFor = (vm: any, id: any) => derivePassphrase(`${vm.ip}:${id}`);

/** Bound concurrent reads on one host so many installations do not spawn unlimited channels. */
async function mapLimit(items: any, limit: any, fn: any) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      await fn(items[i], i);
    }
  }));
}

/**
 * Docker on Windows is often started manually on the VM by an operator. Its
 * worker config contains no secrets (only install flag, storage estimate and
 * symlink choices), so keep a readable copy in the ACL-restricted config dir
 * in addition to the encrypted copy used by the automatic runner.
 */
async function writeManualWorkerConfig(r: any, id: any, vm: any, driver: any, built: any) {
  if (id !== 'docker' || !vm || vm.os !== 'windows' || !built || !built.config) return;
  const json = `${JSON.stringify(built.config, null, 2)}\n`;
  // Operators run DockerInstallation.ps1 manually with -ConfigPath
  // C:\ProgramData\KubeForge\docker\config.json. Provide that exact path as
  // well as the conventional config\worker-config.json used by the runner.
  await driver.putFile(r, id, 'config.json', json, '0600');
  await driver.putFile(r, id, 'config/worker-config.json', json, '0600');
}

function findVm(project: any, name: any) {
  const vm = (project.vms || []).find((v: any) => v.name === name);
  if (!vm) { const e = new Error(`VM "${name}" is not part of this project`); e.status = 404; throw e; }
  return vm;
}

// strips terminal colour codes (PowerShell 7 / some Linux tools colour their output) and masks secret values
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
function redactor(secrets: any) {
  const values = Object.values(secrets).map(String).filter((v) => v.length >= 4);
  return (line: any) => values.reduce((l, v) => l.split(v).join('****'), String(line).replace(ANSI, ''));
}

function pickErrorLine(lines: any) {
  const clean = lines.map((l: any) => l.trim()).filter(Boolean);
  // A script can warn about an optional status callback it never needed. Those
  // lines contain "failed" but are not the install error; if selected they hide
  // the real cause from the AI and produce a bogus diagnosis.
  const BENIGN = /backend (?:endpoint not supplied|callback failed)|summary kept locally/i;
  for (let i = clean.length - 1; i >= 0; i -= 1) {
    if (BENIGN.test(clean[i])) continue;
    if (/error|fail|fatal|cannot|can't|denied|not found|unable|timed out|timeout|refused|conflict|lock/i.test(clean[i])) return clean[i].slice(0, 300);
  }
  return (clean[clean.length - 1] || 'Script exited without output').slice(0, 300);
}

/**
 * A vendor script can stop deliberately when the software is already present.
 * This is NOT a failure to diagnose: asking AI to "fix" it produced port-change
 * or takeover suggestions for a host the user wanted left alone. Keep it a
 * terminal, manual decision and show the script's own explanation verbatim.
 */
const ALREADY_INSTALLED_RE = /KF_ALREADY_INSTALLED:\s*(.+)/i;
function alreadyInstalledNote(tail: any) {
  for (let i = (tail || []).length - 1; i >= 0; i -= 1) {
    const match = ALREADY_INSTALLED_RE.exec(String(tail[i] || '').trim());
    if (match) return (match[1] ?? '').trim().slice(0, 1000);
  }
  return null;
}

const PORT_ISSUE_RE = /(?:^|-)port-(?:conflict|in-use)$|^inst-port-in-use$|port.*(?:in use|conflict)/i;

/**
 * A port conflict is a user decision, not something KubeForge may repair by
 * itself. When the vendor script did not report an existing installation, show
 * two concrete choices: change the configured port, or keep it and let
 * KubeForge stop the exact process holding it after explicit confirmation.
 * No secret values are included in the prompt.
 */
async function portPromptFor({ id, os, vmName, label, values, prepared, diagnosis, reason, driver, r, vm }: any) {
  const keys = [
    prepared?.investigation?.key,
    diagnosis?.matched_id,
    ...(Array.isArray(diagnosis?.matched_knowledge) ? diagnosis.matched_knowledge.map((k: any) => (typeof k === 'string' ? k : k?.id)) : []),
  ].filter(Boolean);
  if (!keys.some((k) => PORT_ISSUE_RE.test(String(k))) && !/(port|listen).*(in use|conflict)/i.test(String(reason || ''))) return null;
  const fields = catalog.portFields(id, os, values || {});
  if (!fields.length) return null;
  const many = fields.length > 1;
  // Read-only. A failure here must not hide the "change port" choice.
  let holders: unknown[] = [];
  let holderInspectError: string | null = null;
  try {
    holders = await portHolders.inspect(driver, r, vm, fields.map((f) => f.value).filter((p) => Number.isInteger(p)));
  } catch (err) {
    holderInspectError = err.message;
  }
  return {
    matchedId: diagnosis?.matched_id || prepared?.investigation?.key || null,
    reason: String(reason || '').slice(0, 1000),
    message: `KubeForge did not find an existing ${label} installation on ${vmName}, but the configured ${many ? 'ports are' : 'port is'} already in use. You can choose a free ${many ? 'port for each entry' : 'port'} below, or keep the current port and explicitly confirm that KubeForge should stop the exact process using it. KubeForge never kills a process or changes a port without your choice.`,
    fields,
    holders,
    holderInspectError,
  };
}

function context(project: any, vmName: any, id: any) {
  const vm = findVm(project, vmName);
  const driver = drivers.forVm(vm);
  const entry = catalog.resolve(id, vm.os);
  return { vm, driver, entry };
}

/** The script shipped by this backend right now, with its hash. */
function backendScript(driver: any, entry: any) {
  const file = path.join(driver.scriptDir(), entry.script);
  const text = fs.readFileSync(file, 'utf8');
  return { name: entry.script, text, sha256: crypto.createHash('sha256').update(text).digest('hex') };
}

/**
 * The VM stores the hash of the script that was uploaded to it. Comparing that
 * with the backend's current file tells the UI whether the VM is running an old
 * copy after a KubeForge update.
 */
function withScriptFreshness(driver: any, entry: any, meta: any) {
  let currentScriptSha256 = null;
  try { currentScriptSha256 = backendScript(driver, entry).sha256; } catch { /* script not shipped for this OS */ }
  return {
    ...meta,
    currentScriptSha256,
    scriptOutdated: Boolean(currentScriptSha256 && meta?.scriptSha256 && meta.scriptSha256 !== currentScriptSha256),
  };
}

/* ------------------------------------------------------------------ prepare */
async function prepare(project: any, vmName: any, id: any, rawValues: any, note: string | null = null) {
  const { vm, driver, entry } = context(project, vmName, id);
  const values = catalog.normalize(id, rawValues, vm.os);
  const built = entry.build(values);
  const pass = passFor(vm, id);

  detailCache.invalidate(project.id, vmName, id);
  return driver.withRemote(vm, async (r: any) => {
    const existing = await driver.readInstallation(r, id);
    if (existing && existing.meta.state === 'running') {
      const e = new Error(`${entry.label} is currently being installed on ${vmName}`); e.status = 409; throw e;
    }
    const scriptName = entry.script;
    const script = fs.readFileSync(path.join(driver.scriptDir(), scriptName), 'utf8');

    await driver.ensureDirs(r, id);
    await driver.putFile(r, id, `script/${scriptName}`, script, '0700');
    await driver.putFile(r, id, driver.runnerName, driver.runner(id, entry, built), '0700');
    for (const f of built.files) await driver.putAbs(r, f.path, f.content, f.mode || '0644');
    await driver.putFile(r, id, 'config/worker-config.json.enc', encryptCbc(JSON.stringify(built.config, null, 2), pass), '0600');
    await driver.putFile(r, id, 'config/values.json.enc', encryptCbc(JSON.stringify(values), pass), '0600');
    await writeManualWorkerConfig(r, id, vm, driver, built);

    const meta = {
      software: id,
      label: entry.label,
      os: vm.os || 'linux',
      script: scriptName,
      command: driver.describeCommand(id, entry, built),
      scriptSha256: crypto.createHash('sha256').update(script).digest('hex'),
      version: built.version,
      instances: built.instances,
      ports: built.ports,
      web: built.web || null,
      accounts: built.accounts.map((a: any) => ({ label: a.label, username: a.username, database: a.database || null })),
      vm: { name: vm.name, ip: vm.ip },
      state: 'prepared',
      attempts: existing ? existing.meta.attempts || 0 : 0,
      createdAt: existing ? existing.meta.createdAt : new Date().toISOString(),
      completedAt: null,
      lastError: null,
      pendingFix: null,
      // A new form submission clears any terminal decision from an earlier run.
      // Otherwise a failed port check could keep asking for a port after the
      // user has already supplied one.
      portPrompt: null,
      manualPrompt: null,
      manualAction: null,
      alreadyInstalled: false,
    };
    await driver.writeMeta(r, id, meta);
    await driver.appendHistory(r, id, 'prepared', note || (existing ? 'Settings updated and script re-uploaded' : 'Script and encrypted config uploaded'), { scriptSha256: meta.scriptSha256 });
    detailCache.invalidate(project.id, vmName, id);
    return meta;
  });
}

/* --------------------------------------------------------- script sync */
/**
 * Replaces the script and generated runner on an already-prepared VM with the
 * copies shipped by the current backend. Used after a KubeForge update so the
 * host does not keep running an older installer. It changes no settings, ports
 * or installation state, and refuses to touch an installation marked running.
 */
async function syncScript(project: any, vmName: any, id: any) {
  const { vm, driver, entry } = context(project, vmName, id);
  const lockKey = `${vm.ip}:${id}`;
  if (running.has(lockKey)) { const e = new Error(`${entry.label} is already running on ${vmName}`); e.status = 409; throw e; }
  detailCache.invalidate(project.id, vmName, id);
  return driver.withRemote(vm, async (r: any) => {
    const info = await driver.readInstallation(r, id);
    if (!info) { const e = new Error(`Nothing prepared for ${entry.label} on ${vmName}; submit the install form first`); e.status = 404; throw e; }
    const meta = info.meta as InstallMeta;
    if (meta.state === 'running') { const e = new Error(`${entry.label} is marked as running on ${vmName}; wait for it to finish`); e.status = 409; throw e; }
    const valuesEnc = await driver.getFile(r, id, 'config/values.json.enc');
    if (!valuesEnc) { const e = new Error('Encrypted values file is missing on the VM; re-submit the install form'); e.status = 404; throw e; }
    const values = JSON.parse(decrypt(valuesEnc, passFor(vm, id)));
    const built = entry.build(values);
    const current = backendScript(driver, entry);
    const previousSha256 = meta.scriptSha256 || null;
    await driver.putFile(r, id, `script/${entry.script}`, current.text, '0700');
    await driver.putFile(r, id, driver.runnerName, driver.runner(id, entry, built), '0700');
    await driver.writeMeta(r, id, {
      ...meta,
      scriptSha256: current.sha256,
      command: driver.describeCommand(id, entry, built),
      scriptSyncedAt: new Date().toISOString(),
    });
    await driver.appendHistory(r, id, 'script_synced', `Replaced ${entry.script} on the VM with the current backend copy`, {
      scriptSha256: current.sha256, previousSha256,
    });
    return { script: entry.script, scriptSha256: current.sha256, previousSha256, updated: previousSha256 !== current.sha256 };
  });
}

/* ------------------------------------------------------------------ run */
async function executeScript(driver: any, r: any, vm: any, id: any, entry: any, values: any, emit: any) {
  const built = entry.build(values);
  // The login of the host itself is handed to the script as KF_HOST_USER / KF_HOST_PASSWORD, over the same stdin/payload channel as
  // the other secrets (never on a command line, never written to disk, masked in logs), for scripts that need to authenticate as that user.
  const cred = r.credential || {};
  const hostEnv: Record<string, string> = {};
  if (cred.username) hostEnv.KF_HOST_USER = cred.username;
  if (['password', 'windows-password'].includes(cred.authType) && cred.secret) hostEnv.KF_HOST_PASSWORD = cred.secret;
  const env = { DEBIAN_FRONTEND: 'noninteractive', ...hostEnv, ...built.env, ...built.secrets };
  return driver.execute(r, vm, id, entry, built, passFor(vm, id), emit, redactor({ ...built.secrets, ...(hostEnv.KF_HOST_PASSWORD ? { KF_HOST_PASSWORD: hostEnv.KF_HOST_PASSWORD } : {}) }), env);
}

async function applyFix(driver: any, project: any, vm: any, id: any, entry: any, diagnosis: any, emit: any, approvedBy: any = null) {
  const issue = {
    vmName: vm.name,
    key: `install-${entry.script}`,
    description: `${entry.label} installation fix`,
    // Placeholders used by PowerShell fixes in the AI knowledge base.
    root: driver.root(id),
    task: `KubeForge-${id}`,
    software: id,
  };
  emit({ type: 'step', message: `Applying fix: ${diagnosis.root_cause}` });
  let results;
  try {
    results = await driver.applyFix(project, issue, diagnosis);
  } catch (err) {
    // The fix itself could fail to reach the host. Record it like any other
    // failed command so the VM audit still explains what KubeForge AI tried.
    results = [{ command: null, stdout: '', stderr: err.message, exitCode: null, success: false, note: `Fix could not be executed: ${err.message}` }];
  }
  for (const x of results) emit({ type: 'log', line: `[fix] ${x.success ? 'ok' : 'FAILED'} (exit ${x.exitCode}): ${x.command || x.note}` });
  return { results, ok: results.length > 0 && results.every((x: any) => x.success), approvedBy: approvedBy || null };
}

function diagnosisSummary(d: any) {
  return {
    rootCause: d.root_cause,
    explanation: d.explanation,
    matchedId: d.matched_id || null,
    confidence: d.confidence,
    riskLevel: d.risk_level,
    plan: (d.remediation_plan || []).map((s: any) => ({
      action: s.action, description: s.description, command: s.command || null,
    })),
  };
}

function fixSummary(results: any) {
  return (results || []).map((x: any) => ({
    command: x.command || null,
    exitCode: x.exitCode,
    success: x.success,
    stdout: String(x.stdout || '').slice(0, 2000),
    stderr: String(x.stderr || '').slice(0, 2000),
    note: x.note || null,
  }));
}

async function run(project: any, vmName: any, id: any, emit: any, { approve = false, restart = false } = {}) {
  const { vm, driver, entry } = context(project, vmName, id);
  const lockKey = `${vm.ip}:${id}`;
  if (running.has(lockKey)) { const e = new Error(`${entry.label} is already running on ${vmName}`); e.status = 409; throw e; }
  detailCache.invalidate(project.id, vmName, id);
  running.add(lockKey);
  try {
    return await driver.withRemote(vm, async (r: any) => {
      const info = await driver.readInstallation(r, id);
      if (!info) { const e = new Error(`Nothing prepared for ${entry.label} on ${vmName}; submit the install form first`); e.status = 404; throw e; }
      const meta = info.meta as InstallMeta;
      // A saved "running" state can outlive the process that started it (restart, lost SSE, killed script).
      // Require the explicit Re-run action so an old state cannot silently start a second installation.
      if (meta.state === 'running' && !approve && !restart) {
        const e = new Error(`${entry.label} is marked as running on ${vmName}. Use Re-run only if the script is no longer active.`);
        e.status = 409;
        throw e;
      }
      if (restart && meta.state === 'running') {
        await driver.appendHistory(r, id, 'restarted', 'Re-run requested for a stalled installation', { by: 'user' });
        emit({ type: 'step', message: 'Re-running a stalled installation' });
      }
      const valuesEnc = await driver.getFile(r, id, 'config/values.json.enc');
      if (!valuesEnc) throw new Error('Encrypted values file is missing on the VM; re-submit the install form');
      const values = JSON.parse(decrypt(valuesEnc, passFor(vm, id)));

      const save = async (patch: any) => { Object.assign(meta, patch); await driver.writeMeta(r, id, meta); };

      // Re-sync the runner, vendor script and manual worker config with the CURRENT backend code
      // before executing. A runner left on the VM by an older prepare/code version may still carry
      // obsolete arguments (e.g. the old dummy -BackendStatusEndpoint
      // http://127.0.0.1:9/kubeforge-unused), which causes a guaranteed-failing callback and
      // misleading "Unable to connect" warnings. This makes stale VM state self-heal.
      const built = entry.build(values);
      const scriptText = fs.readFileSync(path.join(driver.scriptDir(), entry.script), 'utf8');
      const scriptSha256 = crypto.createHash('sha256').update(scriptText).digest('hex');
      await driver.putFile(r, id, `script/${entry.script}`, scriptText, '0700');
      await writeManualWorkerConfig(r, id, vm, driver, built);
      await driver.putFile(r, id, driver.runnerName, driver.runner(id, entry, built), '0700');
      const currentCommand = driver.describeCommand(id, entry, built);
      const synced: Record<string, unknown> = {};
      if (meta.command !== currentCommand) synced.command = currentCommand;
      // Record the hash of the script that was actually uploaded, otherwise the
      // saved hash keeps pointing at the prepare-time copy and the UI reports
      // the VM as permanently outdated after a code update.
      if (meta.scriptSha256 !== scriptSha256) synced.scriptSha256 = scriptSha256;
      if (Object.keys(synced).length) await save(synced);

      const finish = async (state: any, message: any, extra = {}) => {
        await save({ state, ...extra });
        await driver.appendHistory(r, id, state, message);
        emit({ type: 'status', state, message });
        return { state, message, ...extra };
      };

      const preflightGate = async (vals: any, waitForRestart = true): Promise<{ stop: any; host: string[] }> => {
        const none = { stop: null, host: [] as string[] };
        const osName = vm.os || 'linux';
        if (!['linux', 'windows'].includes(osName) || entry.noPreflight) return none;
        const p = preflight.plan(id, vals, osName);
        emit({ type: 'step', message: `Preflight on ${vm.name}: ports ${p.ports.map((x) => x.port).join(', ') || 'none'}, disk space, ${osName === 'windows' ? 'pending reboot, Windows Installer' : 'apt/dpkg health'}` });
        let res: any;
        try { res = await preflight.run(driver, r, p); } catch (err) { res = { ok: false, error: err.message }; }
        if (!res.ok) {
          // Never block an install because the check itself could not run.
          emit({ type: 'log', line: `[preflight] could not run (${res.error}); continuing with the install script` });
          return none;
        }
        if (res.waitedForLock) emit({ type: 'log', line: `[preflight] waited ${res.waitedForLock}s for apt/dpkg (unattended-upgrades) to finish` });
        for (const f of res.findings) if (f.status && f.status !== 'free' && f.status !== 'ok') emit({ type: 'log', line: `[preflight] ${JSON.stringify(f)}` });

        if (res.foreign.length) {
          const where = res.foreign.map((x: any) => x.path).join(', ');
          const note = `${entry.label} is already installed/present on this VM (${where}) and was not installed by KubeForge. Nothing was changed. Use the existing installation, or uninstall it first and re-run.`;
          await driver.appendHistory(r, id, 'already_installed', note, { attempt: meta.attempts, preflight: true });
          await save({ lastError: note });
          return { stop: await finish('failed', note, { alreadyInstalled: true, manualAction: note }), host: [] };
        }
        if (res.portConflicts.length) {
          const fields = catalog.portFields(id, vm.os || 'linux', vals);
          const busy = [...new Set(res.portConflicts.map((c: any) => c.port))] as number[];
          let holders: unknown[] = [];
          let holderInspectError: string | null = null;
          try { holders = await portHolders.inspect(driver, r, vm, busy); } catch (err) { holderInspectError = err.message; }
          const message = preflight.portMessage(entry.label, vm.name, res.portConflicts);
          const portPrompt = {
            matchedId: 'inst-port-in-use', reason: message.slice(0, 1000), message, fields, holders, holderInspectError,
            ports: busy, conflicts: res.portConflicts, preflight: true,
          };
          await driver.appendHistory(r, id, 'preflight_blocked', message, { check: 'port', ports: busy });
          await save({ lastError: message });
          return { stop: await finish('failed', `Port in use (checked before installing): ${busy.join(', ')}`, { manualAction: message, portPrompt }), host: [] };
        }
        if (res.rebootPending) {
          // Restarting a server stays the user's decision, but they should not
          // have to come back here afterwards: watch the VM and carry on.
          const waitMs = rebootWaiter.restartWaitMs();
          if (waitForRestart && waitMs > 0) {
            emit({ type: 'step', message: `${vm.name} has a pending Windows restart (${res.rebootPending}). Restart it now; KubeForge checks every 10s for up to ${Math.round(waitMs / 60000)} minutes and continues automatically.` });
            const back = await rebootWaiter.waitForReboot(vm, {
              before: await rebootWaiter.mark(vm), timeoutMs: waitMs,
              onUpdate: (line: string) => emit({ type: 'step', message: line }),
            });
            if (back.state === 'back') {
              emit({ type: 'step', message: `${back.message}; checking it again` });
              await driver.appendHistory(r, id, 'vm_restarted', back.message, { seconds: back.seconds });
              return preflightGate(vals, false);
            }
          }
          const message = preflight.rebootMessage(entry.label, vm.name, res.rebootPending);
          const manualPrompt = {
            id: 'preflight-reboot', title: 'Restart the Windows VM', reason: message, matchedId: 'win-reboot-pending',
            inspection: [], inspectionEvidence: [], commands: [], external: true, destructive: false, at: new Date().toISOString(),
          };
          await driver.appendHistory(r, id, 'preflight_blocked', message, { check: 'reboot' });
          await save({ lastError: message });
          return { stop: await finish('failed', `Needs manual action: ${message}`, { manualAction: message, manualPrompt }), host: [] };
        }
        if (res.lowStorage.length) {
          const message = preflight.lowStorageMessage(entry.label, res.lowStorage);
          const manualPrompt = {
            id: 'preflight-disk', title: 'Free disk space on the VM', reason: message, matchedId: 'inst-insufficient-disk',
            inspection: [], inspectionEvidence: [], commands: [], external: true, destructive: false, at: new Date().toISOString(),
          };
          await driver.appendHistory(r, id, 'preflight_blocked', message, { check: 'storage' });
          await save({ lastError: message });
          return { stop: await finish('failed', `Needs manual action: ${message}`, { manualAction: message, manualPrompt }), host: [] };
        }
        if (res.host.length) await driver.appendHistory(r, id, 'preflight_host_issue', res.host[0], { issues: res.host });
        else emit({ type: 'log', line: `[preflight] ports free, disk space ok, ${osName === 'windows' ? 'no pending reboot, Windows Installer free' : 'package manager healthy'}` });
        return { stop: null, host: res.host };
      };

      // solution.json lives on the VM: the error, the KubeForge AI diagnosis,
      // the exact commands applied, and what happened on the retry.
      let solution: any = null;
      const saveSolution = async (record: any) => {
        await driver.writeSolution(r, id, {
          host: vm.name, software: id, script: entry.script,
          platform: vm.os || 'linux', updatedAt: new Date().toISOString(), ...record,
        });
        await driver.appendHistory(r, id, 'ai_solution', `KubeForge AI fix: ${record.outcome}`, {
          outcome: record.outcome, error: record.error || null,
          matchedId: record.diagnosis?.matchedId || null,
        });
        emit({ type: 'step', message: 'Solution record saved on the VM (solution.json)' });
      };
      // keep=true is used after a fix is applied: the retry result must still
      // be able to update the same record to resolved/still_failing.
      const settleSolution = async (outcome: any, extra = {}, keep = false) => {
        if (!solution) return;
        solution.outcome = outcome;
        Object.assign(solution, extra);
        await saveSolution(solution);
        if (!keep) solution = null;
      };

      let lastFix = null;
      let lastFixIssue: Record<string, string> = {};
      let lastFixEntries = [];
      let lastSig = null;
      let fixes = 0;
      // Fixes that did not resolve this install: never offered again in this run.
      const triedIds: string[] = [];
      const failedCmds: string[] = [];

      if (approve) {
        if (!driver.fixes) { const e = new Error('Automatic fixes are not available for this VM'); e.status = 409; throw e; }
        if (!meta.pendingFix || !meta.pendingFix.diagnosis) { const e = new Error('There is no fix waiting for approval'); e.status = 409; throw e; }
        // A human approved exactly these commands. Once verified, the
        // experience memory credits the approval so the same fix for the same
        // error can run unattended after it is proven on more hosts.
        const diag = { ...meta.pendingFix.diagnosis, approvedByHuman: true };
        solution = {
          attempt: meta.attempts, command: meta.command, error: meta.lastError, exitCode: null,
          approvedBy: 'user', diagnosis: diagnosisSummary(diag), fix: null, outcome: 'awaiting_approval',
        };
        const fix = await applyFix(driver, project, vm, id, entry, diag, emit, 'user');
        solution.fix = { commands: fixSummary(fix.results), ok: fix.ok, approvedBy: 'user' };
        await driver.appendHistory(r, id, 'fix_applied', diag.root_cause, { matchedId: diag.matched_id, approvedBy: 'user', ok: fix.ok, commands: fix.results.map((x: any) => x.command) });
        await save({ pendingFix: null });
        if (!fix.ok) { await settleSolution('fix_failed'); await harness.recordOutcome(diag, false, { entries: fix.results }); return finish('failed', 'The approved fix did not run cleanly; manual action needed'); }
        await settleSolution('applied', {}, true);
        lastFix = diag;
        lastFixIssue = { key: `install-${id}`, output: meta.lastError || '', description: `${entry.label} installation fix` };
        lastFixEntries = fix.results;
        fixes = 1;
      }

      // eslint-disable-next-line no-constant-condition
      while (true) {
        await save({ state: 'running', attempts: (meta.attempts || 0) + 1, lastError: null, pendingFix: null });
        await driver.appendHistory(r, id, 'attempt_started', `Attempt ${meta.attempts}`, { attempt: meta.attempts });
        emit({ type: 'status', state: 'running', message: `Running ${entry.script} (attempt ${meta.attempts})` });

        // Preflight: check ports, disk space, apt/dpkg health and existing
        // software BEFORE the real script installs anything. A late port
        // failure used to leave the package installed, so the retry with the
        // new port stopped as "already installed".
        const gate = await preflightGate(values);
        if (gate.stop) return gate.stop;
        let code: any;
        let tail: string[];
        if (gate.host.length) {
          code = 'preflight';
          tail = gate.host;
          for (const line of tail) emit({ type: 'log', line: `[preflight] ${line}` });
        } else {
          ({ code, tail } = await executeScript(driver, r, vm, id, entry, values, emit));
        }

        // A vendor script may deliberately stop because the software is already
        // installed. Do not send this to AI: there is nothing to repair, and a
        // suggested port change or takeover would be wrong for an existing host.
        if (code !== 0) {
          const note = alreadyInstalledNote(tail);
          if (note) {
            emit({ type: 'log', line: `[stop] ${note}` });
            await driver.appendHistory(r, id, 'already_installed', note, { attempt: meta.attempts, exitCode: code });
            await save({ lastError: note });
            return finish('failed', note, { alreadyInstalled: true, manualAction: note });
          }
        }

        if (code === 0) {
          if (solution) await settleSolution('resolved', { retry: { exitCode: code, state: 'completed' } });
          if (lastFix) {
            const verifiedFix = {
              issue: lastFixIssue,
              investigation: { key: lastFix.matched_id || lastFixIssue.key, signatures: [lastFixIssue.output].filter(Boolean) },
              diagnosis: lastFix,
              entries: lastFixEntries,
              stage: `install:${id}`,
              verification: { success: true },
            };
            await harness.recordOutcome(lastFix, true, {
              verifiedCase: harness.buildVerifiedCase(project, vm.name, verifiedFix),
              entries: lastFixEntries,
            });
            harness.rememberVerifiedFix(project, vm.name, verifiedFix);
          }
          // Keep the VM lean: the install script is uploaded again by prepare/run whenever
          // it is needed, so remove it now that the install has succeeded. Never delete
          // the status/config/history files the host drawer reads from the VM.
          let scriptCleanupNote = '';
          try {
            if (driver.removeScripts) await driver.removeScripts(r, id);
            emit({ type: 'log', line: `[cleanup] removed KubeForge scripts for ${id} from ${vmName}` });
          } catch (err) {
            scriptCleanupNote = ` (scripts could not be removed from the VM: ${err.message})`;
            emit({ type: 'log', line: `[cleanup] FAILED for ${id}: ${err.message}` });
          }
          return finish('completed', `${entry.label} installed${scriptCleanupNote}`, { completedAt: new Date().toISOString(), lastError: null });
        }

        const errorLine = pickErrorLine(tail);
        if (solution) {
          await settleSolution(solution.fix?.ok ? 'still_failing' : 'fix_failed', { retry: { exitCode: code, state: 'failed' } });
          if (lastFix) {
            await harness.recordOutcome(lastFix, false, { entries: lastFixEntries });
            if (lastFix.matched_id && !triedIds.includes(lastFix.matched_id)) triedIds.push(lastFix.matched_id);
            for (const item of lastFixEntries) if (item && item.command && !failedCmds.includes(item.command)) failedCmds.push(item.command);
            lastFix = null; lastFixIssue = {}; lastFixEntries = [];
          }
        }
        await driver.appendHistory(r, id, 'attempt_failed', errorLine, { attempt: meta.attempts, exitCode: code });
        await save({ lastError: errorLine });
        emit({ type: 'step', message: code === 'preflight'
          ? `Preflight found a host problem; KubeForge AI will repair it before ${entry.script} runs: ${errorLine}`
          : `Script failed (exit ${code}): ${errorLine}` });
        solution = { attempt: meta.attempts, command: meta.command, error: errorLine, exitCode: code, diagnosis: null, fix: null, outcome: 'diagnosing' };

        if (!driver.fixes) { await settleSolution('unsupported'); return finish('failed', `${errorLine} (automatic fixes are not available for this VM; fix the cause and re-run)`); }
        if (fixes >= MAX_FIX_ATTEMPTS) { await settleSolution('stopped'); return finish('failed', `Still failing after ${fixes} automatic fix attempts`); }
        const sig = `${code}:${errorLine}`;
        if (sig === lastSig) { await settleSolution('stopped'); return finish('failed', 'The same failure repeated after the fix; stopping so a human can look'); }
        lastSig = sig;

        const fixIssue = {
          vmName: vm.name,
          key: `install-${entry.script}`,
          description: `${entry.label} installation fix`,
          root: driver.root(id),
          task: `KubeForge-${id}`,
          software: id,
        };
        const prepared = await harness.prepareFix({
          project,
          vmName: vm.name,
          os: vm.os || 'linux',
          currentState: { software: id, attempt: meta.attempts },
          desiredState: {},
          issue: {
            ...fixIssue,
            description: code === 'preflight'
              ? `${entry.label} preflight check on the VM (before the install script) found a host problem: ${errorLine}`
              : `${entry.label} install script failed with exit code ${code}: ${errorLine}`,
            output: tail.slice(-100).join('\n'),
            severity: 'high',
          },
          evidence: [{
            command: entry.script,
            stdout: tail.slice(-80).join('\n'),
            stderr: '',
            exit_code: code,
          }],
          autoApproveRisky: project.autoApproveRisky,
          excludeIds: triedIds,
          failedCommands: failedCmds,
          stage: `install:${id}`,
          emit,
          applyFix: async (diagnosis: any) => (await applyFix(driver, project, vm, id, entry, diagnosis, emit)).results,
        });

        if (prepared.status === 'ai_unavailable') {
          await settleSolution('ai_unavailable', { detail: prepared.diagnosis.explanation });
          return finish('failed', `KubeForge AI service unavailable (${prepared.diagnosis.explanation}); fix the error shown above, then re-run`);
        }

        const diagnosis = prepared.diagnosis;
        solution.diagnosis = diagnosisSummary(diagnosis);
        await driver.appendHistory(r, id, 'diagnosis', diagnosis.root_cause, { matchedId: diagnosis.matched_id, confidence: diagnosis.confidence, risk: diagnosis.risk_level });

        if (prepared.status === 'terminal') {
          // AI confirmed the software is already present. This is a deliberate
          // stop: no port question, no process takeover, no fix of any kind.
          await settleSolution('terminal', { manualAction: prepared.reason });
          return finish('failed', prepared.reason, { alreadyInstalled: true, manualAction: prepared.reason });
        }
        if (prepared.status === 'not_confirmed') {
          // The investigation looked on this VM and did not find what the
          // diagnosed cause requires. Running its fix anyway would be blind.
          await settleSolution('manual_action', { manualAction: prepared.reason });
          return finish('failed', `Needs manual action: ${prepared.reason}`, { manualAction: prepared.reason });
        }
        if (prepared.status === 'manual_action') {
          // Port conflicts get the dedicated two-choice prompt. Every other
          // manual-review case gets a deterministic "external change is done"
          // prompt; the browser is never asked to run a shell command.
          const portPrompt = prepared.playbook?.port
            ? await portPromptFor({
              id, os: vm.os || 'linux', vmName: vm.name, label: entry.label, values,
              prepared, diagnosis, reason: prepared.reason, driver, r, vm,
            })
            : null;
          const manualPrompt = portPrompt ? null : (prepared.manualPrompt || null);
          await settleSolution('manual_action', { manualAction: prepared.reason, portPrompt, manualPrompt });
          return finish('failed', `Needs manual action: ${prepared.reason}`, { manualAction: prepared.reason, portPrompt, manualPrompt });
        }
        if (prepared.status === 'awaiting_approval') {
          await save({
            pendingFix: { diagnosis, reason: prepared.reason, commands: prepared.commands || [], manualPrompt: prepared.manualPrompt || null, at: new Date().toISOString() },
            manualPrompt: prepared.manualPrompt || null,
          });
          await settleSolution('awaiting_approval', { reason: prepared.reason, commands: prepared.commands || [], manualPrompt: prepared.manualPrompt || null });
          return finish('awaiting_approval', `Fix needs approval: ${prepared.reason}`, { manualPrompt: prepared.manualPrompt || null });
        }

        fixes += 1;
        solution.fix = { commands: fixSummary(prepared.entries), ok: prepared.status === 'applied', auto: true };
        await driver.appendHistory(r, id, 'fix_applied', diagnosis.root_cause, { matchedId: diagnosis.matched_id, auto: true, ok: solution.fix.ok, commands: prepared.entries.map((x: any) => x.command) });
        if (prepared.status !== 'applied') {
          await settleSolution('fix_failed');
          return finish('failed', `The automatic fix did not run cleanly (${prepared.reason}); manual action needed`);
        }
        await settleSolution('applied', {}, true);
        lastFix = diagnosis;
        // Carry the real error line: without it the verified case was stored
        // under the generic "<Label> installation fix" text, which then matched
        // every later failure of that software and replayed an unrelated fix.
        lastFixIssue = { ...fixIssue, output: errorLine || '' };
        lastFixEntries = prepared.entries;
      }
    });
  } finally {
    running.delete(lockKey);
    detailCache.invalidate(project.id, vmName, id);
  }
}

/* -------------------------------------------------------------- port retry */
/**
 * Applies a user-chosen port to the encrypted saved values and re-uploads the
 * prepared install. This never guesses a port and never touches the running
 * process: it only changes this software's form values, then the caller runs
 * the normal install flow again.
 */
async function retryPorts(project: any, vmName: any, id: any, ports: any) {
  const { vm, driver, entry } = context(project, vmName, id);
  const values = await driver.withRemote(vm, async (r: any) => {
    const info = await driver.readInstallation(r, id);
    if (!info) { const e = new Error(`Nothing prepared for ${entry.label} on ${vmName}`); e.status = 404; throw e; }
    const meta = info.meta as InstallMeta;
    if (!meta.portPrompt) {
      const e = new Error(`KubeForge did not ask for a new ${entry.label} port on ${vmName}`); e.status = 409; throw e;
    }
    const encrypted = await driver.getFile(r, id, 'config/values.json.enc');
    if (!encrypted) { const e = new Error('Encrypted values file is missing on the VM; re-submit the install form'); e.status = 404; throw e; }
    return JSON.parse(decrypt(encrypted, passFor(vm, id)));
  });
  const applied = catalog.applyPortValues(id, vm.os || 'linux', values, ports);
  const summary = applied.changed.map((c) => `${c.label}: ${c.from} → ${c.to}`).join(', ');
  const meta = await prepare(project, vmName, id, applied.values, `New port chosen by user after a port conflict (${summary}); script re-uploaded`);
  return { ...meta, portsChanged: applied.changed };
}

/* ---------------------------------------------------- user-authorized takeover */
/**
 * The second port-conflict choice: keep the configured port after the user
 * confirms the exact PIDs. Re-inspects immediately so a recycled PID can never
 * be killed, refuses protected system/remote-access processes, and records the
 * exact commands on the VM. Only then is the prompt cleared for a normal re-run.
 */
async function clearPort(project: any, vmName: any, id: any, holders: any, { confirmed = false } = {}) {
  if (confirmed !== true) {
    const e = new Error('Explicit confirmation is required before stopping the process using the port'); e.status = 400; throw e;
  }
  const { vm, driver, entry } = context(project, vmName, id);
  const lockKey = `${vm.ip}:${id}`;
  if (running.has(lockKey)) { const e = new Error(`${entry.label} is already running on ${vmName}`); e.status = 409; throw e; }

  detailCache.invalidate(project.id, vmName, id);
  return driver.withRemote(vm, async (r: any) => {
    const info = await driver.readInstallation(r, id);
    if (!info) { const e = new Error(`Nothing prepared for ${entry.label} on ${vmName}`); e.status = 404; throw e; }
    const meta = info.meta as InstallMeta;
    if (!meta.portPrompt) { const e = new Error(`KubeForge did not ask for a port decision on ${vmName}`); e.status = 409; throw e; }
    if (meta.alreadyInstalled) { const e = new Error(`${entry.label} is already installed; no process was stopped`); e.status = 409; throw e; }

    // A preflight prompt names the exact busy ports (e.g. Tomcat's port+1).
    const ports = (Array.isArray(meta.portPrompt.ports) && meta.portPrompt.ports.length
      ? meta.portPrompt.ports
      : (meta.portPrompt.fields || []).map((f) => f.value)).filter((p: any) => Number.isInteger(p));
    const fresh = await portHolders.inspect(driver, r, vm, ports);
    const requested = new Set((Array.isArray(holders) ? holders : []).map((h) => `${Number(h?.port)}:${Number(h?.pid)}`));
    const chosen = fresh.filter((h) => requested.has(`${h.port}:${h.pid}`));

    // Everything changed since the prompt was rendered: do not kill a PID the
    // user never saw.
    if (!chosen.length && fresh.length) {
      const e = new Error('The process using the port changed since KubeForge asked. Refresh the page and confirm the new PID.');
      e.status = 409; throw e;
    }
    const protectedHolder = chosen.find((h) => h.protected);
    if (protectedHolder) {
      const e = new Error(`KubeForge will not stop ${protectedHolder.name || `PID ${protectedHolder.pid}`}: ${protectedHolder.protectedReason}. Choose a different port.`);
      e.status = 409; throw e;
    }

    const results = chosen.length ? await portHolders.stop(driver, r, vm, chosen) : [];
    const commands = results.flatMap((x) => (x.commands || []).map((c: any) => c.command)).filter(Boolean);
    if (!results.every((x) => x.success)) {
      await driver.appendHistory(r, id, 'port_takeover_failed', 'The user chose to keep the port, but stopping the holder failed', { commands, approvedBy: 'user', ok: false });
      const e = new Error(`KubeForge could not stop the process using the port. Commands: ${commands.join(' ; ')}`);
      e.status = 500; throw e;
    }
    if (chosen.length) {
      const still = await portHolders.inspect(driver, r, vm, ports);
      if (still.length) {
        await driver.appendHistory(r, id, 'port_takeover_failed', 'The port is still in use after stopping the confirmed process', { commands, approvedBy: 'user', ok: false });
        const e = new Error(`Port ${still.map((h) => h.port).join(', ')} is still in use; choose a different port.`); e.status = 409; throw e;
      }
    }

    const at = new Date().toISOString();
    const summary = chosen.length
      ? `User chose to keep the configured port; stopped ${chosen.map((h) => `PID ${h.pid} (${h.name || 'unknown'}) on port ${h.port}`).join(', ')}`
      : 'User chose to keep the configured port; it was already free when checked';
    await driver.appendHistory(r, id, chosen.length ? 'fix_applied' : 'port_decision', summary, {
      approvedBy: 'user', ok: true, commands, matchedId: meta.portPrompt.matchedId || null, portDecision: 'takeover',
    });
    if (chosen.length && info.solution) {
      await driver.writeSolution(r, id, {
        ...info.solution,
        updatedAt: at,
        outcome: 'applied',
        manualAction: null,
        portPrompt: null,
        fix: { commands: results.flatMap((x) => x.commands || []), ok: true, approvedBy: 'user', note: summary },
      });
      await driver.appendHistory(r, id, 'ai_solution', 'KubeForge AI fix: applied (user-authorized port takeover)', { outcome: 'applied', commands });
    }

    const nextMeta = {
      ...meta,
      state: 'prepared',
      portPrompt: null,
      manualPrompt: null,
      manualAction: null,
      alreadyInstalled: false,
      pendingFix: null,
      lastError: null,
      portDecision: { mode: 'takeover', at, holders: results.map(({ port, pid, name, command, user, os, protected: blocked }) => ({ port, pid, name, command, user, os, protected: blocked })), commands, note: summary },
    };
    await driver.writeMeta(r, id, nextMeta);
    detailCache.invalidate(project.id, vmName, id);
    return { ...nextMeta, portsCleared: chosen.map(({ port, pid, name }) => ({ port, pid, name })) };
  });
}

/* ------------------------------------------- external manual-change acknowledgement */
/**
 * Confirms an external change (VM size, Vault credential, CIDR, firewall) that
 * cannot be executed from this host session. It never runs a client-supplied
 * command; it only records the decision and lets the normal verify/re-run flow
 * continue. Requires the exact prompt KubeForge generated.
 */
async function acknowledgeManual(project: any, vmName: any, id: any, { confirmed = false } = {}) {
  if (confirmed !== true) {
    const e = new Error('Explicit confirmation is required before continuing'); e.status = 400; throw e;
  }
  const { vm, driver, entry } = context(project, vmName, id);
  const lockKey = `${vm.ip}:${id}`;
  if (running.has(lockKey)) { const e = new Error(`${entry.label} is already running on ${vmName}`); e.status = 409; throw e; }

  detailCache.invalidate(project.id, vmName, id);
  return driver.withRemote(vm, async (r: any) => {
    const info = await driver.readInstallation(r, id);
    if (!info) { const e = new Error(`Nothing prepared for ${entry.label} on ${vmName}`); e.status = 404; throw e; }
    const currentMeta = info.meta as InstallMeta;
    const prompt = currentMeta.manualPrompt;
    if (!prompt) { const e = new Error(`KubeForge did not ask for a manual action on ${vmName}`); e.status = 409; throw e; }
    if (currentMeta.alreadyInstalled || prompt.external !== true) {
      const e = new Error('This prompt does not represent an external change'); e.status = 409; throw e;
    }

    const at = new Date().toISOString();
    const summary = `User confirmed the external change for ${prompt.title || prompt.id || entry.label}; KubeForge will verify automatically`;
    await driver.appendHistory(r, id, 'manual_action_confirmed', summary, {
      approvedBy: 'user', matchedId: prompt.matchedId || null, inspection: prompt.inspection || [],
    });
    const meta = {
      ...currentMeta,
      state: 'prepared',
      manualPrompt: null,
      manualAction: null,
      pendingFix: null,
      lastError: null,
      manualDecision: { at, matchedId: prompt.matchedId || null, title: prompt.title || null, confirmedBy: 'user' },
    };
    await driver.writeMeta(r, id, meta);
    if (info.solution) {
      await driver.writeSolution(r, id, {
        ...info.solution,
        updatedAt: at,
        outcome: 'awaiting_verification',
        manualPrompt: null,
        manualAction: null,
        fix: { commands: [], ok: true, approvedBy: 'user', note: summary },
      });
    }
    detailCache.invalidate(project.id, vmName, id);
    return { ...meta, verifiedBy: 'rerun' };
  });
}

/* ------------------------------------------------------------------ read */
/** Reads one installation. `remote` lets a bulk read reuse an already-open host session. */
async function readDetails(project: any, vmName: any, id: any, { reveal = false, remote = null } = {}) {
  const { vm, driver, entry } = context(project, vmName, id);
  const read = async (r: any) => {
    const info = await driver.readInstallation(r, id);
    if (!info) return null;
    const pass = passFor(vm, id);
    const cfgEnc = await driver.getFile(r, id, 'config/worker-config.json.enc');
    const valEnc = await driver.getFile(r, id, 'config/values.json.enc');
    const out: Record<string, unknown> = { ...info, meta: withScriptFreshness(driver, entry, info.meta), root: driver.root(id), encryptedPreview: cfgEnc ? cfgEnc.toString('base64').slice(0, 96) : null, config: null, values: null, accounts: info.meta.accounts || [] };
    if (cfgEnc) out.config = JSON.parse(decrypt(cfgEnc, pass));
    if (valEnc) {
      const values = JSON.parse(decrypt(valEnc, pass));
      out.values = Object.fromEntries(entry.fields.filter((f: any) => !f.secret).map((f: any) => [f.key, values[f.key]]));
      const built = entry.build(values);
      out.accounts = built.accounts.map((a: any) => ({ label: a.label, username: a.username, database: a.database || null, password: reveal ? built.secrets[a.secretEnv] || null : null, passwordSet: Boolean(built.secrets[a.secretEnv]) }));
    }
    return out;
  };
  return remote ? read(remote) : driver.withRemote(vm, read);
}

async function readOverview(project: any, vmName: any, remote = null) {
  const vm = findVm(project, vmName);
  const driver = drivers.forVm(vm);
  const read = async (r: any) => {
    const all = (await driver.listInstallations(r)) || [];
    // Installation records live on the machine. A host shared by several projects exposes the same
    // records, so only return the ones that belong to the kind of project being viewed.
    const allowed = catalog.visibleIds(project.type);
    const active = all.filter((i: any) => i.meta?.state !== 'uninstalled');
    const visible = allowed ? active.filter((i: any) => allowed.includes(i.software)) : active;
    const withFreshness = visible.map((i: any) => {
      let meta = i.meta;
      try { meta = withScriptFreshness(driver, catalog.resolve(i.software, vm.os), i.meta); } catch { /* not a catalog entry or script missing */ }
      return { ...i, meta };
    });
    // Tells the UI whether an uninstaller exists for this software on this host's OS.
    // Browser links let the user verify web software (Tomcat, WildFly, NGINX...) in one click.
    return withFreshness.map((i: any) => ({
      ...i,
      uninstallable: catalog.canUninstall(i.software, vm.os),
      links: catalog.webLinks(i.software, { ...i.meta, vm: { ...(i.meta?.vm || {}), ip: i.meta?.vm?.ip || vm.ip }, os: i.meta?.os || vm.os }),
    }));
  };
  return remote ? read(remote) : driver.withRemote(vm, read);
}

/** Cached read: repeated terminal/reveal clicks do not reconnect to the host. */
async function details(project: any, vmName: any, id: any, { reveal = false } = {}) {
  const key = detailCache.keyFor(project.id, vmName, id, reveal);
  const cached = detailCache.get(key);
  if (cached) return cached;
  const info = await readDetails(project, vmName, id, { reveal });
  if (info) detailCache.set(key, info, reveal);
  return info;
}

async function overview(project: any, vmName: any) {
  return readOverview(project, vmName);
}

/**
 * Fast Check Connection read: one SSH/WinRM session per host lists installations and reads every
 * installation's detail in parallel inside that session, instead of one connection per item.
 */
async function snapshot(project: any, vmName: any, { reveal = false } = {}) {
  const vm = findVm(project, vmName);
  const driver = drivers.forVm(vm);
  return driver.withRemote(vm, async (r: any) => {
    const installations = await readOverview(project, vmName, r);
    const details: Record<string, unknown> = {};
    await mapLimit(installations.map((i: any) => i.software), 4, async (id: any) => {
      try { details[id] = await readDetails(project, vmName, id, { reveal, remote: r }); } catch { /* the overview is still useful */ }
    });
    return { installations, details };
  });
}

/* ------------------------------------------------------------------ uninstall */
/**
 * Runs the matching uninstall script for an installation that was actually completed on this host.
 * Refuses to run when the same software is not installed (or is still prepared/running/failed), so an
 * uninstall can never be triggered just because some other project put the host in its VM list.
 */
async function uninstall(project: any, vmName: any, id: any, emit: any, { purgeData = false } = {}) {
  // No catalog.resolve() here: some installers (e.g. the Kerberos worker) have no generic form,
  // but they still have a matching uninstaller recorded in catalog.UNINSTALL_SCRIPTS.
  const vm = findVm(project, vmName);
  const driver = drivers.forVm(vm);
  const script = catalog.uninstallScript(id, vm.os);
  const installed = await driver.withRemote(vm, (r: any) => driver.readInstallation(r, id));
  if (!installed || installed.meta?.software !== id) { const e = new Error(`${id} is not installed on ${vmName}`); e.status = 409; throw e; }
  // A failed uninstall leaves the software installed. Keep that record actionable so the
  // user can retry after fixing the cause (e.g. a missing temp dir on Windows).
  const retryable = installed.meta.state === 'completed' || installed.meta.uninstallFailed === true;
  if (!retryable) { const e = new Error(`Only a completed ${id} installation (or a failed uninstall to retry) can be uninstalled (current state: ${installed.meta.state})`); e.status = 409; throw e; }
  if (running.has(`${vm.ip}:${id}`)) { const e = new Error(`${id} is busy on ${vmName}`); e.status = 409; throw e; }

  const windows = vm.os === 'windows';
  // The Kerberos DC script is launched with noDecrypt (it gets its settings from
  // the backend API), so its state root has no worker-config.json.enc. Its
  // uninstaller must not ask the runner to decrypt a file that was never uploaded.
  const noDecrypt = windows && id === 'kerberos-dc';
  // The uninstallers delete their own state directory, so the runner must not write status back into it.
  const uninstaller = windows
    ? { script, uninstall: true, ...(noDecrypt ? { noDecrypt: true } : {}) }
    : { script, configArg: 'positional', noStatus: true, decryptOptional: true };
  const built = windows
    ? {
        winArgs: noDecrypt
          ? ['-Yes', ...(purgeData ? ['-PurgeData'] : [])]
          : ['-ConfigPath', '@cfg', '-Yes', ...(purgeData ? ['-PurgeData'] : [])],
        args: [], env: {}, secrets: {},
      }
    : { args: ['--yes', ...(purgeData ? ['--purge-data'] : [])], env: {}, secrets: {} };
  const localScript = fs.readFileSync(path.join(driver.scriptDir(), script), 'utf8');
  // Uninstall wrappers source/dot-source a shared helper from their own script
  // directory. Upload it too, otherwise they abort before doing any cleanup.
  const helperName = windows ? 'UninstallCommon.ps1' : 'UninstallCommon.sh';
  const helperPath = path.join(driver.scriptDir(), helperName);
  const helper = fs.existsSync(helperPath) ? fs.readFileSync(helperPath, 'utf8') : null;

  detailCache.invalidate(project.id, vmName, id);
  const result = await driver.withRemote(vm, async (r: any) => {
    await driver.ensureDirs(r, id);
    await driver.putFile(r, id, `script/${script}`, localScript, '0700');
    if (helper !== null) await driver.putFile(r, id, `script/${helperName}`, helper, '0700');
    await driver.putFile(r, id, driver.runnerName, driver.runner(id, uninstaller, built), '0700');
    emit({ type: 'step', message: `Running ${script} on ${vmName}` });

    const result = await driver.execute(r, vm, id, uninstaller, built, passFor(vm, id), emit, (l: any) => String(l), {}, { uninstall: windows });
    if (result.code === 0) {
      // A successful uninstall removes every trace of this software on the VM: scripts,
      // JSON state, config, logs and the runner's uninstall status. Only this software.
      let cleanupNote = '';
      try {
        if (driver.cleanup) await driver.cleanup(r, id);
        emit({ type: 'log', line: `[cleanup] removed all KubeForge traces for ${id} from ${vmName}` });
      } catch (err) {
        cleanupNote = ` (some KubeForge traces could not be removed: ${err.message})`;
        emit({ type: 'log', line: `[cleanup] FAILED for ${id}: ${err.message}` });
        // Even when a file is locked, hide the card: Check Connection ignores uninstalled records.
        try {
          await driver.writeMeta(r, id, { ...installed.meta, state: 'uninstalled', uninstallFailed: false, lastError: null });
        } catch { /* the state root may already be gone */ }
      }
      const message = `${installed.meta.label || id} uninstalled from ${vmName}${cleanupNote}`;
      emit({ type: 'status', state: 'uninstalled', message });
      return { state: 'uninstalled', message };
    }
    // Keep the record so the user can retry, and remember why this attempt failed.
    const message = `Uninstall failed (exit ${result.code}): ${pickErrorLine(result.tail || [])}`;
    try {
      await driver.appendHistory(r, id, 'uninstall_failed', message, { exitCode: result.code });
      await driver.writeMeta(r, id, { ...installed.meta, state: 'completed', uninstallFailed: true, lastError: message });
    } catch { /* the script may already have removed its own state before failing */ }
    emit({ type: 'status', state: 'failed', message });
    return { state: 'failed', message };
  });
  detailCache.invalidate(project.id, vmName, id);
  return result;
}

export default { prepare, syncScript, run, retryPorts, clearPort, acknowledgeManual, details, overview, snapshot, uninstall, findVm, MAX_FIX_ATTEMPTS, passFor };

export { prepare };
export { syncScript };
export { run };
export { retryPorts };
export { clearPort };
export { acknowledgeManual };
export { details };
export { overview };
export { snapshot };
export { uninstall };
export { findVm };
export { MAX_FIX_ATTEMPTS };
export { passFor };
