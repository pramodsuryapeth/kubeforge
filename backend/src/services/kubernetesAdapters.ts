/**
 * Distribution/CNI adapter metadata shared by project validation, provisioning,
 * verification and the repair harness.
 *
 * KubeForge supports three real provisioning methods. The old code had the
 * command branches, but the supported CNI matrix was implicit and failures
 * were handed to KubeForge AI as a generic "provisioning failed" string. This
 * module makes the choice explicit so that:
 *
 *   - the browser can explain what a selected CNI actually does on a method;
 *   - the API validates the same list the browser offers;
 *   - provisioning never silently swaps a CNI for another one;
 *   - validation and failure investigation use canonical issue keys that the
 *     local knowledge base already knows about.
 */
const PROVISIONING_METHODS = ['RKE2', 'kubeadm', 'Kubespray'];
const CNI_OPTIONS = ['Calico', 'Cilium', 'Flannel', 'Weave', 'Canal'];

/**
 * mode:
 *   builtin  — the distribution installs/configures the CNI itself
 *   operator — kubeadm applies the Tigera operator (Canal uses VXLAN)
 *   cli      — kubeadm uses the vendor CLI
 *   manifest — kubeadm/RKE2 applies a manifest after kubeconfig exists
 *   external — Kubespray runs with no plugin, then KubeForge applies a manifest
 */
const CNI_MATRIX: Record<string, Record<string, { mode: string; value: string; warning?: string }>> = {
  RKE2: {
    Calico: { mode: 'builtin', value: 'calico' },
    Cilium: { mode: 'builtin', value: 'cilium' },
    Canal: { mode: 'builtin', value: 'canal' },
    Flannel: {
      mode: 'manifest',
      value: 'none',
      warning: 'RKE2 has no standalone Flannel built-in. KubeForge sets cni: none and applies the Flannel manifest after the control plane is ready.',
    },
    Weave: {
      mode: 'manifest',
      value: 'none',
      warning: 'RKE2 has no Weave built-in. KubeForge sets cni: none and applies the community-maintained Weave manifest.',
    },
  },
  kubeadm: {
    Calico: { mode: 'operator', value: 'calico' },
    Cilium: { mode: 'cli', value: 'cilium' },
    Flannel: { mode: 'manifest', value: 'flannel' },
    Weave: {
      mode: 'manifest',
      value: 'weave',
      warning: 'Weave is a legacy/best-effort path because Weaveworks shut down; KubeForge applies the community fork manifest.',
    },
    Canal: {
      mode: 'operator',
      value: 'canal',
      warning: 'Canal is installed through the Calico operator using VXLAN encapsulation (Calico + Flannel behaviour).',
    },
  },
  Kubespray: {
    Calico: { mode: 'builtin', value: 'calico' },
    Cilium: { mode: 'builtin', value: 'cilium' },
    Flannel: { mode: 'builtin', value: 'flannel' },
    Canal: { mode: 'builtin', value: 'canal' },
    Weave: {
      mode: 'external',
      value: 'none',
      warning: 'Current Kubespray releases have no native Weave plugin. KubeForge runs cluster.yml with no plugin and applies the community Weave manifest afterwards.',
    },
  },
};

/** Kubectl label selector used by post-install health verification. */
const CNI_SELECTORS: Record<string, string> = {
  Calico: 'k8s-app=calico-node',
  Canal: 'k8s-app=calico-node',
  Cilium: 'k8s-app=cilium',
  Flannel: 'app=flannel',
  Weave: 'name=weave-net',
};

const KUBECONFIG_CANDIDATES: Record<string, string[]> = {
  RKE2: ['/etc/rancher/rke2/rke2.yaml', '/root/.kube/config'],
  kubeadm: ['/root/.kube/config', '/etc/kubernetes/admin.conf'],
  Kubespray: ['/etc/kubernetes/admin.conf', '/root/.kube/config'],
};

/**
 * Namespace where each CNI actually runs. Guessing kube-system for every
 * plugin produced false validation failures for kubeadm's Tigera operator
 * (calico-system) and the Flannel manifest (kube-flannel).
 */
function cniNamespace(method: any, cni: any) {
  const support = cniSupport(method, cni);
  if (!support) return 'kube-system';
  if (method === 'kubeadm' && (cni === 'Calico' || cni === 'Canal')) return 'calico-system';
  if (cni === 'Flannel' && method !== 'Kubespray') return 'kube-flannel';
  return 'kube-system';
}

function cniHealthQuery(project: Record<string, any> = {}) {
  const selector = CNI_SELECTORS[String(project.cni)];
  if (!selector) return null;
  return `-n ${cniNamespace(project.provisioningMethod, project.cni)} get pods -l ${selector} --no-headers`;
}

function cniSupport(method: any, cni: any) {
  const entry = (CNI_MATRIX[method] || {})[cni];
  if (!entry) return null;
  return { ...entry };
}

function validateDistribution(project: Record<string, any> = {}) {
  const errors: string[] = [];
  if (!PROVISIONING_METHODS.includes(project.provisioningMethod)) {
    errors.push(`Provisioning method must be one of ${PROVISIONING_METHODS.join(', ')}`);
  }
  if (!CNI_OPTIONS.includes(project.cni)) {
    errors.push(`CNI must be one of ${CNI_OPTIONS.join(', ')}`);
  } else if (PROVISIONING_METHODS.includes(project.provisioningMethod)
    && !cniSupport(project.provisioningMethod, project.cni)) {
    errors.push(`CNI "${project.cni}" is not supported on ${project.provisioningMethod}`);
  }
  return errors;
}

/**
 * Chooses a real host for remediation. Local Kubespray/controller failures
 * must not become a fake "cluster" VM that has no credential and cannot be
 * repaired; every other method prefers the VM named in the ProvisionError.
 */
function repairTarget({ method, err = {}, vms = [] }: { method?: string; err?: { vm?: { name?: string } }; vms?: any[] } = {}) {
  const usable = (vms || []).filter(Boolean);
  const fallback = usable.find((v: any) => v.role === 'Control Plane') || usable[0] || null;
  if (method === 'Kubespray') return fallback;
  const named = err.vm && err.vm.name;
  return usable.find((v: any) => v.name === named) || fallback;
}

/**
 * Maps a real provisioning failure onto a knowledge-base id before retrieval.
 * Returns null when the error text is not distinctive enough; in that case the
 * harness falls back to normal investigation rather than guessing.
 */
/**
 * Canonical keys for post-provision validation checks. CNI health reuses the
 * distribution-specific playbook when the detail is distinctive; everything
 * else maps to a bounded generic playbook so validation still enters the same
 * evidence -> AI -> safety -> verify loop.
 */
const VALIDATION_ISSUE_KEYS: Record<string, string> = {
  'control-plane-reachable': 'cluster-control-plane-unreachable',
  'kubeconfig-selected': 'cluster-kubeconfig-missing',
  'distribution-service': 'cluster-service-not-running',
  'node-readiness': 'cluster-node-not-ready',
  coredns: 'cluster-coredns-not-ready',
  'pod-health': 'cluster-pod-not-healthy',
  'service-networking': 'cluster-service-networking-failed',
};

function validationIssueKey({ method, cni, key, detail = '' }: { method?: string | undefined; cni?: string | undefined; key?: string | undefined; detail?: string } = {}) {
  if (key === 'cni-health') {
    return repairIssueKey({ method, cni, output: detail })
      || 'cluster-cni-not-ready';
  }
  return VALIDATION_ISSUE_KEYS[key ?? ''] || 'cluster-validation-failed';
}

function repairIssueKey({ method, cni, output = '', command = '' }: { method?: string | undefined; cni?: string | undefined; output?: string; command?: string } = {}) {
  const text = `${command || ''}\n${output || ''}`.toLowerCase();

  if (method === 'RKE2') {
    if (/failed to pull image|image pull backoff|registry\.rancher\.com|containerd failed to pull/.test(text)) return 'rke2-image-pull-failed';
    if (/token mismatch|ca cert hash|failed to get ca certs|node-token/.test(text)) return 'rke2-token-mismatch';
    if (/config\.yaml|invalid token|server address|node-type/.test(text)) return 'rke2-config-invalid';
    if (/cni|calico|cilium|flannel|canal|weave|multus|\/etc\/cni\/net\.d/.test(text)) return 'rke2-cni-conflict';
    if (/rke2-server|rke2-agent|systemctl enable --now rke2/.test(text)) return 'rke2-service-not-running';
    if (/pod ?cidr|kube_pods_subnet|network is already allocated/.test(text)) return 'cni-cidr-mismatch';
  }

  if (method === 'Kubespray') {
    if (/permission denied \(publickey\)|host key verification failed|ansible_ssh_private_key_file/.test(text)) return 'kubespray-ssh-auth-failed';
    if (/python3.*(not found|missing)|python is required|ansible_python_interpreter/.test(text)) return 'kubespray-python-missing';
    if (/no hosts matched|undefined variable|hosts\.ini|ansible inventory|inventory/.test(text)) return 'kubespray-inventory-invalid';
    if (/cni|calico|cilium|flannel|canal|weave|crashloop/.test(text)) return 'kubespray-cni-deploy-failed';
    if (/pod ?cidr|kube_pods_subnet|network is already allocated/.test(text)) return 'cni-cidr-mismatch';
  }

  if (method === 'kubeadm') {
    if (/kubeadm join/.test(text) && /unexpected output|parse/.test(text)) return 'kubeadm-join-parse-failure';
    if (/pod ?cidr|ipam|cluster-cidr|network is already allocated/.test(text)) return 'cni-cidr-mismatch';
    if (/cni|calico|cilium|flannel|weave|canal|tigera|kube-flannel/.test(text)) return 'kubeadm-cni-install-failed';
  }
  return null;
}

/**
 * Human-readable summary used in the first provisioning log line and in the
 * UI. A silent fallback is never acceptable: if a CNI is emulated or needs an
 * extra manifest, the user is told which path is running.
 */
function describeProvisioning(project: Record<string, any> = {}) {
  const support = cniSupport(project.provisioningMethod, project.cni);
  if (!support) return `${project.provisioningMethod || 'unknown'} with ${project.cni || 'unknown CNI'}`;
  const label = support.mode === 'builtin' ? support.value : `${support.value} (${support.mode})`;
  return `${project.provisioningMethod} with ${project.cni} → ${label}`;
}

export default {
  PROVISIONING_METHODS,
  CNI_OPTIONS,
  CNI_MATRIX,
  CNI_SELECTORS,
  KUBECONFIG_CANDIDATES,
  cniSupport,
  cniNamespace,
  cniHealthQuery,
  validateDistribution,
  repairIssueKey,
  validationIssueKey,
  repairTarget,
  describeProvisioning,
};

export { PROVISIONING_METHODS };
export { CNI_OPTIONS };
export { CNI_MATRIX };
export { CNI_SELECTORS };
export { KUBECONFIG_CANDIDATES };
export { cniSupport };
export { cniNamespace };
export { cniHealthQuery };
export { validateDistribution };
export { repairIssueKey };
export { validationIssueKey };
export { repairTarget };
export { describeProvisioning };
