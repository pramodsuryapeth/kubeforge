import sshClient from './sshClient.ts';
import mod_vault from './cryptoVault.ts';
import type { AppError } from '../types.ts';
const { getCredential } = mod_vault;

/**
 * Unique host identity for cluster nodes.
 *
 * Kubernetes names a node after its OS hostname. VMs cloned from one template
 * keep the template's hostname (two VMs both called "pramod"), and the second
 * node is then rejected or overwrites the first when it joins. Discovery
 * reads every hostname, setup refuses to start while two nodes share one, and
 * the user picks the new names; KubeForge applies them with hostnamectl.
 */

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const RESERVED = new Set(['localhost', 'localhost-localdomain', 'localdomain']);

/** A safe single-label hostname suggestion from any text (the project's VM name). */
function suggestHostname(text: string): string {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/g, '');
}

/** Why a hostname cannot be used for a cluster node, or null when it is fine. */
function hostnameProblem(name: string): string | null {
  const value = String(name || '').trim();
  if (!value) return 'is empty';
  if (value !== value.toLowerCase()) return 'must be lowercase';
  if (!LABEL.test(value)) return 'may use only a-z, 0-9 and "-", up to 63 characters, not starting or ending with "-"';
  if (RESERVED.has(value)) return 'is reserved';
  return null;
}

interface HostnameReport {
  ok: boolean;
  duplicates: Array<{ hostname: string; vms: string[] }>;
  invalid: Array<{ vm: string; hostname: string; reason: string }>;
  unknown: string[];
  suggestions: Record<string, string>;
}

/** Duplicate / invalid hostnames among the reachable project VMs, from discovery. */
function hostnameReport(project: any, vmNames?: string[]): HostnameReport {
  const names = vmNames || (project.vms || []).map((v: any) => v.name);
  const byHost = new Map<string, string[]>();
  const invalid: HostnameReport['invalid'] = [];
  const unknown: string[] = [];
  for (const vmName of names) {
    const d = (project.discovery || {})[vmName];
    if (!d || d.connection !== 'Connected') continue; // eslint-disable-line no-continue
    const hostname = String(d.hostname || '').trim().toLowerCase();
    if (!hostname) { unknown.push(vmName); continue; } // eslint-disable-line no-continue
    const problem = hostnameProblem(hostname);
    if (problem) invalid.push({ vm: vmName, hostname, reason: problem });
    byHost.set(hostname, [...(byHost.get(hostname) || []), vmName]);
  }
  const duplicates = [...byHost.entries()]
    .filter(([, vms]) => vms.length > 1)
    .map(([hostname, vms]) => ({ hostname, vms }));
  const suggestions: Record<string, string> = {};
  for (const vm of project.vms || []) suggestions[vm.name] = suggestHostname(vm.name);
  return { ok: duplicates.length === 0 && invalid.length === 0, duplicates, invalid, unknown, suggestions };
}

function describeReport(report: HostnameReport): string {
  const parts = [
    ...report.duplicates.map((d) => `${d.vms.join(' and ')} all use the hostname "${d.hostname}"`),
    ...report.invalid.map((i) => `${i.vm} hostname "${i.hostname}" ${i.reason}`),
  ];
  return parts.join('; ');
}

/** Shell that sets the hostname, keeps /etc/hosts in step and stops cloud-init from undoing it. */
function setHostnameCommand(name: string, stamp: string): string {
  return [
    'set -e',
    'mkdir -p /var/backups/kubeforge/hostname',
    `cp -a /etc/hosts /var/backups/kubeforge/hostname/hosts.${stamp}`,
    `hostnamectl set-hostname ${name}`,
    `if grep -qE '^127\\.0\\.1\\.1[[:space:]]' /etc/hosts; then sed -i -E 's/^127\\.0\\.1\\.1[[:space:]].*/127.0.1.1 ${name}/' /etc/hosts; else echo '127.0.1.1 ${name}' >> /etc/hosts; fi`,
    "if [ -d /etc/cloud/cloud.cfg.d ]; then printf 'preserve_hostname: true\\n' > /etc/cloud/cloud.cfg.d/99-kubeforge-hostname.cfg; fi",
    'hostnamectl --static',
  ].join('\n');
}

function restoreHostnameCommand(previous: string, stamp: string): string {
  return `hostnamectl set-hostname ${previous} && cp -a /var/backups/kubeforge/hostname/hosts.${stamp} /etc/hosts && rm -f /etc/cloud/cloud.cfg.d/99-kubeforge-hostname.cfg`;
}

/**
 * Validates the user's chosen names (each valid, all unique across the
 * project once applied) and sets them on the VMs. Every change is written to
 * the execution log with a rollback command, so Rollback restores the old name.
 */
async function applyHostnames(project: any, requested: Record<string, string>, onLog: (entry: any) => void = () => {}) {
  const wanted: Record<string, string> = {};
  for (const [vmName, raw] of Object.entries(requested || {})) {
    const vm = (project.vms || []).find((v: any) => v.name === vmName);
    if (!vm) {
      const err: AppError = new Error(`Unknown host "${vmName}"`);
      err.status = 400;
      throw err;
    }
    const name = String(raw || '').trim().toLowerCase();
    const problem = hostnameProblem(name);
    if (problem) {
      const err: AppError = new Error(`Hostname "${raw}" for ${vmName} ${problem}`);
      err.status = 400;
      throw err;
    }
    wanted[vmName] = name;
  }
  if (!Object.keys(wanted).length) {
    const err: AppError = new Error('No hostnames given');
    err.status = 400;
    throw err;
  }

  // Uniqueness over the final state: new names plus the unchanged hosts' current names.
  const final = new Map<string, string>();
  for (const vm of project.vms || []) {
    const current = String(((project.discovery || {})[vm.name] || {}).hostname || '').toLowerCase();
    const name = wanted[vm.name] || current;
    if (!name) continue; // eslint-disable-line no-continue
    if (final.has(name)) {
      const err: AppError = new Error(`Hostname "${name}" would be used by both ${final.get(name)} and ${vm.name}; every node needs its own name`);
      err.status = 400;
      throw err;
    }
    final.set(name, vm.name);
  }

  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
  const results: Array<{ vm: string; from: string; to: string; ok: boolean; error?: string }> = [];
  for (const [vmName, name] of Object.entries(wanted)) {
    const vm = project.vms.find((v: any) => v.name === vmName);
    const previous = String(((project.discovery || {})[vmName] || {}).hostname || '').trim();
    if (previous.toLowerCase() === name) {
      results.push({ vm: vmName, from: previous, to: name, ok: true });
      continue; // eslint-disable-line no-continue
    }
    // eslint-disable-next-line no-await-in-loop
    const credential = await getCredential(vm.credentialRef);
    let result: any;
    try {
      if (!credential) throw new Error(`No credential for "${vm.credentialRef}"`);
      // eslint-disable-next-line no-await-in-loop
      result = await sshClient.withConnection(vm, credential, (conn: any) => sshClient.exec(conn, setHostnameCommand(name, stamp), {
        sudo: true,
        password: credential.authType === 'password' ? credential.secret : null,
      }));
    } catch (err: any) {
      result = { code: 1, stdout: '', stderr: err.message };
    }
    const ok = result.code === 0 && String(result.stdout || '').trim().split('\n').pop() === name;
    const entry = {
      vmName,
      issueKey: 'duplicate-hostname',
      description: `Set hostname ${previous || '(unknown)'} -> ${name} (chosen by the user)`,
      command: `hostnamectl set-hostname ${name}`,
      rollbackCommand: previous && hostnameProblem(previous.toLowerCase()) === null ? restoreHostnameCommand(previous, stamp) : null,
      stdout: result.stdout || '',
      stderr: result.stderr || '',
      exitCode: result.code,
      success: ok,
      stage: 'remediation',
      appliedAt: new Date().toISOString(),
    };
    project.executionLog.push(entry);
    onLog(entry);
    if (ok) project.discovery = { ...project.discovery, [vmName]: { ...project.discovery[vmName], hostname: name } };
    results.push({ vm: vmName, from: previous, to: name, ok, error: ok ? undefined : (result.stderr || result.stdout || 'failed') });
  }
  if (typeof project.markModified === 'function') project.markModified('discovery');
  return { results, report: hostnameReport(project) };
}

export default { suggestHostname, hostnameProblem, hostnameReport, describeReport, applyHostnames, setHostnameCommand };
export { suggestHostname, hostnameProblem, hostnameReport, describeReport, applyHostnames, setHostnameCommand };
