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
    const readyNodes = (nodes.stdout.match(/\bReady\b/g) || []).length;

    const pods = await kubectl('get pods -A --no-headers');
    const podLines = pods.stdout.split('\n').map((l: any) => l.trim()).filter(Boolean);
    const unhealthyPods = podLines.filter((l: any) => !/\b(Running|Completed)\b/.test(l));

    const coredns = await kubectl('-n kube-system get pods -l k8s-app=kube-dns --no-headers');
    const dnsHealthy = /Running/.test(coredns.stdout);

    const svc = await kubectl('get svc -A --no-headers');

    const selector = CNI_SELECTORS[project.cni];
    const namespace = cniNamespace(project.provisioningMethod, project.cni);
    const query = cniHealthQuery(project);
    const cniPods = query
      ? await kubectl(query)
      : { code: 1, stdout: `No health selector configured for ${project.cni}`, stderr: '' };
    const cniHealthy = /Running/.test(cniPods.stdout);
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
        detail: `${readyNodes}/${totalNodes} Ready`,
        evidenceCommand: evidenceCommand('get nodes -o wide'),
      },
      {
        key: 'coredns', vmName: host,
        check: 'CoreDNS', status: dnsHealthy ? 'pass' : 'fail',
        detail: coredns.stdout.split('\n')[0] || 'kube-dns pods not found',
        evidenceCommand: evidenceCommand('-n kube-system get pods -l k8s-app=kube-dns -o wide'),
      },
      {
        key: 'cni-health', vmName: host,
        check: `CNI (${project.cni})`, status: cniHealthy ? 'pass' : 'fail',
        detail: cniHealthy ? `${namespace}/${selector} pods Running (${support ? support.mode : 'unknown'} mode)` : (cniPods.stdout || cniPods.stderr || `${project.cni} pods not found in ${namespace}`).slice(0, 200),
        evidenceCommand: query ? evidenceCommand(query) : `echo "No health selector configured for ${project.cni}"`,
      },
      {
        key: 'pod-health', vmName: host,
        check: 'Pod health (all namespaces)', status: unhealthyPods.length === 0 ? 'pass' : 'fail',
        detail: unhealthyPods.length === 0 ? `${podLines.length} pod(s) Running/Completed` : `${unhealthyPods.length} pod(s) not healthy`,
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

export default { validateClusterHealth, kubeconfigPreamble };

export { validateClusterHealth };
export { kubeconfigPreamble };
