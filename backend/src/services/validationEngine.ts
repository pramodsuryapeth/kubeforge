import sshClient from './sshClient.ts';
import mod_64 from './cryptoVault.ts';
import mod_65 from './kubernetesAdapters.ts';
const { getCredential } = mod_64;
const { KUBECONFIG_CANDIDATES, CNI_SELECTORS, cniSupport, cniNamespace, cniHealthQuery } = mod_65;

// Tries the chosen distribution's kubeconfig locations first, then the other
// known ones, so validation works for RKE2, kubeadm and Kubespray alike.
function kubeconfigPreamble(project: any) {
  const preferred = KUBECONFIG_CANDIDATES[project.provisioningMethod] || [];
  const all = [...preferred, '/etc/rancher/rke2/rke2.yaml', '/root/.kube/config', '/etc/kubernetes/admin.conf'];
  const paths = [...new Set(all)];
  return `for kc in ${paths.join(' ')}; do\n  if [ -f "$kc" ]; then export KUBECONFIG="$kc"; break; fi\ndone`;
}

interface PodRow { namespace: string; name: string; ready: number; total: number; status: string; restarts: number }

/**
 * Parses `kubectl get pods [--all-namespaces] --no-headers`. A pod is healthy
 * only when it finished (Completed/Succeeded) or is Running with every
 * container ready: "0/1 Running" (still starting or failing its readiness
 * probe) used to count as healthy because the line contained "Running".
 */
function parsePods(stdout: string, withNamespace: boolean): PodRow[] {
  const rows: PodRow[] = [];
  for (const line of String(stdout || '').split('\n')) {
    const cols = line.trim().split(/\s+/);
    const offset = withNamespace ? 1 : 0;
    const ready = /^(\d+)\/(\d+)$/.exec(cols[offset + 1] || '');
    if (!ready) continue; // eslint-disable-line no-continue
    rows.push({
      namespace: withNamespace ? (cols[0] || '') : '',
      name: cols[offset] || '',
      ready: Number(ready[1]),
      total: Number(ready[2]),
      status: cols[offset + 2] || '',
      restarts: Number.parseInt(cols[offset + 3] || '0', 10) || 0,
    });
  }
  return rows;
}

function podHealthy(pod: PodRow): boolean {
  if (pod.status === 'Completed' || pod.status === 'Succeeded') return true;
  return pod.status === 'Running' && pod.total > 0 && pod.ready === pod.total;
}

function describePod(pod: PodRow): string {
  return `${pod.namespace ? `${pod.namespace}/` : ''}${pod.name} ${pod.ready}/${pod.total} ${pod.status}${pod.restarts ? ` (${pod.restarts} restarts)` : ''}`;
}

function distributionServiceCommand(method: any) {
  if (method === 'RKE2') return 'systemctl is-active rke2-server 2>/dev/null || echo inactive';
  return 'systemctl is-active kubelet 2>/dev/null || echo inactive';
}

async function validateClusterHealth(project: any, vms = project.vms) {
  const controlPlane = vms.find((v: any) => v.role === 'Control Plane');
  if (!controlPlane) throw new Error('No provisioned Control Plane node to validate against');

  const credential = await getCredential(controlPlane.credentialRef);
  if (!credential) throw new Error(`No credential registered for "${controlPlane.credentialRef}"`);

  return sshClient.withConnection(controlPlane, credential, async (conn: any) => {
    const preamble = kubeconfigPreamble(project);
    const sudoOptions = { sudo: true, password: credential.authType === 'password' ? credential.secret : null };
    const kubectl = (args: any) => sshClient.exec(conn, `${preamble}\nkubectl ${args} 2>&1`, sudoOptions);
    const shell = (command: any) => sshClient.exec(conn, command, sudoOptions);
    const evidenceCommand = (args: any) => `${preamble}\nkubectl ${args} 2>&1 || true`;

    const nodes = await kubectl('get nodes --no-headers');
    const totalNodes = vms.length;
    const nodeRows = nodes.stdout.split('\n').map((l: any) => l.trim().split(/\s+/)).filter((cols: any) => cols.length >= 2 && /Ready/.test(cols[1]));
    const readyNodes = nodeRows.filter((cols: any) => cols[1].split(',')[0] === 'Ready').length;
    const notReadyNodes = nodeRows.filter((cols: any) => cols[1].split(',')[0] !== 'Ready').map((cols: any) => `${cols[0]} ${cols[1]}`);

    const pods = await kubectl('get pods -A --no-headers');
    const podRows = parsePods(pods.stdout, true);
    const unhealthyPods = podRows.filter((pod) => !podHealthy(pod));

    const coredns = await kubectl('-n kube-system get pods -l k8s-app=kube-dns --no-headers');
    const dnsRows = parsePods(coredns.stdout, false);
    const dnsHealthy = dnsRows.length > 0 && dnsRows.every(podHealthy);

    const svc = await kubectl('get svc -A --no-headers');

    const selector = CNI_SELECTORS[project.cni];
    const namespace = cniNamespace(project.provisioningMethod, project.cni);
    const query = cniHealthQuery(project);
    const cniPods = query
      ? await kubectl(query)
      : { code: 1, stdout: `No health selector configured for ${project.cni}`, stderr: '' };
    const cniRows = parsePods(cniPods.stdout, false);
    const cniReady = cniRows.filter(podHealthy).length;
    // CNI agents run as a DaemonSet: one ready pod per node, not just "one is Running".
    const cniHealthy = cniRows.length > 0 && cniRows.every(podHealthy) && cniReady >= totalNodes;
    const support = cniSupport(project.provisioningMethod, project.cni);

    const kubeconfigPaths = [...new Set([
      ...(KUBECONFIG_CANDIDATES[project.provisioningMethod] || KUBECONFIG_CANDIDATES.kubeadm || []),
      '/etc/rancher/rke2/rke2.yaml', '/root/.kube/config', '/etc/kubernetes/admin.conf',
    ])];
    const kubeconfig = await shell(`${preamble}\necho "\${KUBECONFIG}"`);
    const distroService = await shell(distributionServiceCommand(project.provisioningMethod));
    const distroHealthy = (distroService.stdout || '').trim().toLowerCase() === 'active';
    const host = controlPlane.name;

    // Every failed check carries a canonical key plus a read-only command the
    // harness can re-run for fresh evidence. Without those, validation failures
    // used to end as an opaque "Failed" with no AI repair path at all.
    return [
      {
        key: 'control-plane-reachable', vmName: host,
        check: 'Control plane reachable', status: nodes.code === 0 ? 'pass' : 'fail',
        detail: nodes.code === 0 ? 'kubectl get nodes succeeded' : (nodes.stderr || nodes.stdout).slice(0, 200),
        evidenceCommand: evidenceCommand('get nodes -o wide'),
      },
      {
        key: 'kubeconfig-selected', vmName: host,
        check: 'Kubeconfig selected', status: Boolean((kubeconfig.stdout || '').trim()) ? 'pass' : 'fail',
        detail: (kubeconfig.stdout || '').trim() || `No kubeconfig found in ${kubeconfigPaths.join(', ')}`,
        evidenceCommand: `ls -l ${kubeconfigPaths.join(' ')} 2>&1 || true`,
      },
      {
        key: 'distribution-service', vmName: host,
        check: `${project.provisioningMethod} service`, status: distroHealthy ? 'pass' : 'fail',
        detail: (distroService.stdout || 'inactive').trim(),
        evidenceCommand: distributionServiceCommand(project.provisioningMethod),
      },
      {
        key: 'node-readiness', vmName: host,
        check: 'Node readiness', status: readyNodes === totalNodes ? 'pass' : 'fail',
        detail: `${readyNodes}/${totalNodes} Ready${notReadyNodes.length ? ` (${notReadyNodes.join(', ')})` : ''}`,
        evidenceCommand: evidenceCommand('get nodes -o wide'),
      },
      {
        key: 'coredns', vmName: host,
        check: 'CoreDNS', status: dnsHealthy ? 'pass' : 'fail',
        detail: dnsRows.length
          ? (dnsHealthy ? `${dnsRows.length}/${dnsRows.length} CoreDNS pod(s) ready` : dnsRows.filter((pod) => !podHealthy(pod)).map(describePod).join('; '))
          : 'kube-dns pods not found',
        evidenceCommand: evidenceCommand('-n kube-system get pods -l k8s-app=kube-dns -o wide'),
      },
      {
        key: 'cni-health', vmName: host,
        check: `CNI (${project.cni})`, status: cniHealthy ? 'pass' : 'fail',
        detail: cniHealthy
          ? `${cniReady}/${totalNodes} ${selector} pods ready in ${namespace} (${support ? support.mode : 'unknown'} mode)`
          : (cniRows.length
            ? `${cniReady}/${totalNodes} ${selector} pods ready in ${namespace}: ${cniRows.filter((pod) => !podHealthy(pod)).map(describePod).join('; ') || 'fewer pods than nodes'}`
            : (cniPods.stdout || cniPods.stderr || `${project.cni} pods not found in ${namespace}`)).slice(0, 300),
        evidenceCommand: query ? evidenceCommand(query) : `echo "No health selector configured for ${project.cni}"`,
      },
      {
        key: 'pod-health', vmName: host,
        check: 'Pod health (all namespaces)', status: unhealthyPods.length === 0 ? 'pass' : 'fail',
        detail: unhealthyPods.length === 0
          ? `${podRows.length} pod(s) Running/Completed`
          : `${unhealthyPods.length} of ${podRows.length} pod(s) not healthy: ${unhealthyPods.slice(0, 5).map(describePod).join('; ')}${unhealthyPods.length > 5 ? '; …' : ''}`,
        unhealthy: unhealthyPods.slice(0, 20).map(describePod),
        evidenceCommand: evidenceCommand('get pods -A -o wide'),
      },
      {
        key: 'service-networking', vmName: host,
        check: 'Service networking', status: svc.code === 0 ? 'pass' : 'fail',
        detail: svc.code === 0 ? `${svc.stdout.split('\n').filter(Boolean).length} service(s) registered` : 'kubectl get svc failed',
        evidenceCommand: evidenceCommand('get svc -A'),
      },
    ];
  });
}

export default { validateClusterHealth, kubeconfigPreamble, parsePods, podHealthy };

export { parsePods };
export { podHealthy };

export { validateClusterHealth };
export { kubeconfigPreamble };
