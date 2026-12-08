import mod_52 from './kubernetesAdapters.ts';
const { cniSupport } = mod_52;

const CHECKS = [
  {
    key: 'swap-enabled',
    label: 'Swap disabled',
    severity: 'medium',
    isIssue: (d: any) => d.swapEnabled === true,
    evidenceCommand: 'free -h',
  },
  {
    key: 'missing-br-netfilter',
    label: 'br_netfilter kernel module loaded',
    severity: 'high',
    // Missing discovery facts fail closed instead of crashing preflight.
    isIssue: (d: any = {}) => !((d.kernelModules || {}).br_netfilter),
    evidenceCommand: 'lsmod | grep br_netfilter',
  },
  {
    key: 'missing-overlay-module',
    label: 'overlay kernel module loaded',
    severity: 'high',
    isIssue: (d: any = {}) => !((d.kernelModules || {}).overlay),
    evidenceCommand: 'lsmod | grep overlay',
  },
  {
    key: 'sysctl-bridge-nf-call-iptables',
    label: 'net.bridge.bridge-nf-call-iptables = 1',
    severity: 'high',
    isIssue: (d: any = {}) => (d.sysctl || {})['net.bridge.bridge-nf-call-iptables'] !== 1,
    evidenceCommand: 'sysctl net.bridge.bridge-nf-call-iptables',
  },
  {
    key: 'sysctl-ip-forward',
    label: 'net.ipv4.ip_forward = 1',
    severity: 'high',
    isIssue: (d: any = {}) => (d.sysctl || {})['net.ipv4.ip_forward'] !== 1,
    evidenceCommand: 'sysctl net.ipv4.ip_forward',
  },
  {
    key: 'dns-resolution-failure',
    label: 'DNS resolution working',
    severity: 'medium',
    isIssue: (d: any) => !d.dnsResolves,
    evidenceCommand: 'curl -I https://kubernetes.io',
  },
  {
    key: 'existing-k8s-leftovers',
    label: 'No leftover Kubernetes components',
    severity: 'high',
    isIssue: (d: any) => d.existingK8sLeftovers === true,
    evidenceCommand: 'ls -la /etc/kubernetes/ /var/lib/etcd 2>&1',
  },
  {
    key: 'time-sync-drift',
    label: 'System clock synced (NTP)',
    severity: 'medium',
    isIssue: (d: any) => !d.timeSynced,
    evidenceCommand: 'timedatectl status',
  },
  {
    key: 'kubespray-python-missing',
    label: 'Python 3 available for Kubespray',
    severity: 'high',
    methods: ['Kubespray'],
    isIssue: (d: any) => d.python3Available === false,
    evidenceCommand: 'command -v python3 || true',
  },
];

const BASE_LINUX_FACTS = [
  'swapEnabled', 'kernelModules', 'sysctl', 'dnsResolves', 'timeSynced',
  'existingK8sLeftovers', 'containerRuntimeActive', 'diskFreeGb',
];

interface MethodProfile {
  checks: string[];
  discoveryFacts: string[];
  evidenceCommands: string[];
  minCpuCores: { controlPlane: number; worker: number };
  minRamGb: { controlPlane: number; worker: number };
}

interface ProjectLike {
  type?: string;
  provisioningMethod?: string;
  cni?: string;
  kubernetesVersion?: string;
  podCidr?: string;
  serviceCidr?: string;
  vms?: Array<{ role?: string }>;
}

/** Facts the AI should see in currentState, plus extra read-only commands worth collecting. */
const METHOD_PROFILES = {
  RKE2: {
    checks: CHECKS.filter((c) => !c.methods || c.methods.includes('RKE2')).map((c) => c.key),
    discoveryFacts: [...BASE_LINUX_FACTS, 'rke2ServicePresent', 'rke2ServiceActive', 'cniConfigFiles', 'containerdVersion'],
    evidenceCommands: [
      'systemctl is-active rke2-server rke2-agent 2>/dev/null || true',
      'ls -la /etc/cni/net.d 2>/dev/null || true',
      'containerd --version 2>/dev/null || true',
    ],
    minCpuCores: { controlPlane: 2, worker: 1 },
    minRamGb: { controlPlane: 2, worker: 2 },
  },
  kubeadm: {
    checks: CHECKS.filter((c) => !c.methods || c.methods.includes('kubeadm')).map((c) => c.key),
    discoveryFacts: [...BASE_LINUX_FACTS, 'kubeadmAvailable', 'kubeletAvailable', 'cniConfigFiles', 'containerdVersion'],
    evidenceCommands: [
      'command -v kubeadm || true',
      'command -v kubelet || true',
      'ls -la /etc/cni/net.d 2>/dev/null || true',
    ],
    minCpuCores: { controlPlane: 2, worker: 1 },
    minRamGb: { controlPlane: 2, worker: 2 },
  },
  Kubespray: {
    checks: CHECKS.filter((c) => !c.methods || c.methods.includes('Kubespray')).map((c) => c.key),
    discoveryFacts: [...BASE_LINUX_FACTS, 'python3Available', 'ansibleUser', 'cniConfigFiles'],
    evidenceCommands: [
      'command -v python3 || true',
      'ls -la /etc/cni/net.d 2>/dev/null || true',
      'hostname -f',
    ],
    minCpuCores: { controlPlane: 2, worker: 1 },
    minRamGb: { controlPlane: 2, worker: 2 },
  },
} satisfies Record<string, MethodProfile>;

function profileFor(method: string): MethodProfile {
  return (METHOD_PROFILES as Record<string, MethodProfile>)[method] ?? METHOD_PROFILES.kubeadm;
}

function checksForMethod(method: string) {
  const profile = profileFor(method);
  return CHECKS.filter((check) => profile.checks.includes(check.key));
}

function desiredStateSignature(project: ProjectLike = {}) {
  return JSON.stringify([
    project.type || 'kubernetes',
    project.provisioningMethod,
    project.cni,
    project.kubernetesVersion,
    project.podCidr,
    project.serviceCidr,
    (project.vms || []).map((v) => v.role).sort(),
  ]);
}

/**
 * Builds a fresh desired state for the selected distribution. Storing the
 * signature lets setup/retry rebuild it when a CNI, CIDR or method changes
 * instead of comparing new hosts against a stale snapshot.
 */
function buildDesiredState(project: ProjectLike = {}) {
  const requested = project.provisioningMethod ?? '';
  const method = requested in METHOD_PROFILES ? requested : 'kubeadm';
  const profile = profileFor(method);
  const hasControlPlane = (project.vms || []).some((v) => v.role === 'Control Plane');
  const support = cniSupport(method, project.cni);

  return {
    checks: profile.checks,
    discoveryFacts: profile.discoveryFacts,
    evidenceCommands: profile.evidenceCommands,
    minCpuCores: hasControlPlane ? profile.minCpuCores.controlPlane : profile.minCpuCores.worker,
    minRamGb: hasControlPlane ? profile.minRamGb.controlPlane : profile.minRamGb.worker,
    kubernetesVersion: project.kubernetesVersion,
    provisioningMethod: method,
    cni: project.cni,
    cniMode: support ? support.mode : null,
    cniValue: support ? support.value : null,
    podCidr: project.podCidr,
    serviceCidr: project.serviceCidr,
    signature: desiredStateSignature(project),
  };
}

/** Replaces project.desiredState only when the project's relevant config changed. */
function ensureDesiredState(project: any) {
  if (!project) return null;
  if (!project.desiredState || project.desiredState.signature !== desiredStateSignature(project)) {
    project.desiredState = buildDesiredState(project);
  }
  return project.desiredState;
}

export default { CHECKS, METHOD_PROFILES, checksForMethod, buildDesiredState, desiredStateSignature, ensureDesiredState };

export { CHECKS };
export { METHOD_PROFILES };
export { checksForMethod };
export { buildDesiredState };
export { desiredStateSignature };
export { ensureDesiredState };
