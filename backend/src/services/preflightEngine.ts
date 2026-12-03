import mod_41 from './requirementEngine.ts';
const { CHECKS } = mod_41;

/**
 * CURRENT STATE vs DESIRED STATE -> DIFF.
 * Returns a flat list of issues; an empty list means READY, otherwise the
 * project should route through the Evidence -> AI -> Safety -> Remediation
 * loop before provisioning is allowed.
 *
 * `desiredState.checks` is method-specific: RKE2, kubeadm and Kubespray do
 * not all have the same prerequisites, so the diff must not run a generic
 * list that has nothing to do with the selected installer.
 */
function generateDiff(discoveryByVm: any, desiredState: Record<string, any> = {}) {
  const issues: any[] = [];
  const allowed = Array.isArray(desiredState.checks) ? new Set(desiredState.checks) : null;
  const checks = CHECKS.filter((check) => !allowed || allowed.has(check.key));

  for (const [vmName, d] of Object.entries(discoveryByVm || {}) as Array<[string, any]>) {
    if (d.connection === 'Failed') {
      // Unreachable VMs are excluded from the cluster upstream (see
      // setupOrchestrator's getUsableVMs) rather than being treated as a
      // fixable issue — skip it here defensively so isIssue() never runs
      // against a discovery record that's missing most of its fields.
      continue; // eslint-disable-line no-continue
    }

    for (const check of checks) {
      if (check.isIssue(d, desiredState)) {
        issues.push({
          vmName,
          key: check.key,
          label: check.label,
          description: `${check.label} — check failed on ${vmName} (${d.ip})`,
          severity: check.severity,
        });
      }
    }

    if (d.cpuCores < desiredState.minCpuCores) {
      issues.push({
        vmName,
        key: 'insufficient-cpu',
        label: 'Minimum CPU met',
        description: `${vmName} has ${d.cpuCores} vCPU, but ${desiredState.minCpuCores}+ are required for a ${d.role} node`,
        severity: 'high',
      });
    }
    if (d.ramGb < desiredState.minRamGb) {
      issues.push({
        vmName,
        key: 'insufficient-memory',
        label: 'Minimum RAM met',
        description: `${vmName} has ${d.ramGb}GB RAM, but ${desiredState.minRamGb}GB+ are required`,
        severity: 'high',
      });
    }
  }

  return issues;
}

export default { generateDiff };

export { generateDiff };
