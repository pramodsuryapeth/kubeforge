import mod_requirements from './requirementEngine.ts';
import mod_preflight from './preflightEngine.ts';
const { buildDesiredState } = mod_requirements;
const { generateDiff } = mod_preflight;

/**
 * Pre-flight go/no-go from data already stored on the project.
 *
 * This deliberately performs no network or host access. It answers "is the
 * evidence on disk sufficient to start setup?" and lists every blocker with its
 * source. A live connection check is a separate action.
 */

export type Verdict = 'go' | 'needs-repair' | 'no-go';

function blocker(key: string, detail: string, source: string) {
  return { key, detail: String(detail).slice(0, 400), source };
}

function warning(key: string, detail: string, source: string) {
  return { key, detail: String(detail).slice(0, 400), source };
}

const SEVERITY_RANK: Record<string, number> = { high: 3, medium: 2, low: 1 };

export function preflightReport(project: any, { now = new Date() } = {}) {
  const blockers: any[] = [];
  const warnings: any[] = [];
  const vms = Array.isArray(project && project.vms) ? project.vms : [];
  const discovery = project && project.discovery && typeof project.discovery === 'object' ? project.discovery : {};
  const hosts = Object.keys(discovery);

  if (!project) throw new Error('Project is required');
  if (!vms.length) blockers.push(blocker('no-hosts', 'The project has no hosts', 'project'));
  if (project.activeJob) blockers.push(blocker('active-job', `A job is already active: ${project.activeJob}`, 'project'));
  if (project.pendingApproval) blockers.push(blocker('pending-approval', 'A previous run is waiting for an approval decision', 'project'));
  if (project.provisioned) blockers.push(blocker('already-provisioned', 'The project is already provisioned; use validation/repair instead of setup', 'project'));

  for (const vm of vms) {
    if (!vm || !vm.name) {
      blockers.push(blocker('invalid-host', 'A host entry has no name', 'project'));
      continue;
    }
    if (!vm.credentialRef) blockers.push(blocker(`no-credential:${vm.name}`, `${vm.name} has no credential reference`, 'project'));
    if (!vm.ip) blockers.push(blocker(`no-ip:${vm.name}`, `${vm.name} has no address`, 'project'));
    const row = discovery[vm.name];
    if (!row) {
      blockers.push(blocker(`no-discovery:${vm.name}`, `${vm.name} has not been discovered`, 'discovery'));
      continue;
    }
    if (row.connection === 'Failed') {
      blockers.push(blocker(`unreachable:${vm.name}`, `${vm.name} was unreachable during the stored discovery`, 'discovery'));
    }
  }

  if (vms.length && !hosts.length) {
    blockers.push(blocker('no-discovery', 'No discovery snapshot is stored; run read-only discovery first', 'discovery'));
  }
  for (const host of hosts) {
    if (!vms.some((vm: any) => vm && vm.name === host)) warnings.push(warning(`orphan-discovery:${host}`, `${host} has discovery data but is no longer in the project`, 'discovery'));
  }

  let issues: any[] = [];
  let desiredState: any = null;
  if (project.type === 'kubernetes') {
    try {
      desiredState = project.desiredState && project.desiredState.signature
        ? project.desiredState
        : buildDesiredState(project);
    } catch (err: any) {
      blockers.push(blocker('invalid-config', `Kubernetes configuration is incomplete: ${err.message}`, 'config'));
    }
    if (desiredState) {
      issues = generateDiff(discovery, desiredState);
      for (const issue of issues) {
        const entry = {
          key: String(issue.key || ''),
          host: String(issue.vmName || ''),
          label: String(issue.label || ''),
          severity: String(issue.severity || 'medium'),
          detail: String(issue.description || '').slice(0, 400),
        };
        if ((SEVERITY_RANK[entry.severity] || 0) >= 3) blockers.push(blocker(`preflight:${entry.key}:${entry.host}`, entry.detail, 'preflight'));
        else warnings.push(warning(`preflight:${entry.key}:${entry.host}`, entry.detail, 'preflight'));
      }
    }
    const controlPlanes = vms.filter((vm: any) => vm.role === 'Control Plane').length;
    if (vms.length && !controlPlanes) blockers.push(blocker('no-control-plane', 'No host has the Control Plane role', 'config'));
    if (desiredState && !desiredState.cniMode) blockers.push(blocker('unsupported-cni', `The selected CNI is not supported by ${project.provisioningMethod}`, 'config'));
  } else if (project.type === 'kerberos') {
    const dcs = vms.filter((vm: any) => vm.role === 'DC').length;
    if (vms.length && !dcs) blockers.push(blocker('no-domain-controller', 'No host has the DC role', 'config'));
    if (vms.length && dcs > 1) warnings.push(warning('multiple-domain-controllers', 'More than one DC is configured; verify the domain model', 'config'));
  } else if (project.type === 'software') {
    // Software projects have no cluster-level preflight; host reachability is the gate.
  } else {
    blockers.push(blocker('unknown-project-type', `Unknown project type: ${project.type}`, 'project'));
  }

  let verdict: Verdict;
  if (blockers.length) verdict = 'no-go';
  else if (warnings.length) verdict = 'needs-repair';
  else verdict = 'go';

  return {
    verdict,
    ready: verdict === 'go',
    blockers,
    warnings,
    issues,
    desiredStateSignature: desiredState ? desiredState.signature : null,
    hostSummary: {
      configured: vms.length,
      discovered: hosts.length,
      connected: hosts.filter((h) => discovery[h] && discovery[h].connection === 'Connected').length,
      failed: hosts.filter((h) => discovery[h] && discovery[h].connection === 'Failed').length,
    },
    checkedAt: now.toISOString(),
    derivedFrom: 'stored-discovery',
    hostContact: false,
  };
}

export default { preflightReport };
