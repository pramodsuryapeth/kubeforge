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
// Methods offered for new projects. Kubespray was retired on 2026-12-12: the
// native kubeadm and RKE2 installers cover the same clusters with per-step
// resume and logs. Existing Kubespray projects still load, run and roll back.
const SELECTABLE_PROVISIONING_METHODS = ['RKE2', 'kubeadm'];
const CNI_OPTIONS = ['Calico', 'Cilium', 'Flannel', 'Weave', 'Canal'];

/**
 * mode:
 *   builtin  — the distribution installs/configures the CNI itself
 *   operator — kubeadm applies the Tigera operator (Canal uses VXLAN)
 *   cli      — kubeadm uses the vendor CLI
 *   manifest — kubeadm/RKE2 applies a manifest after kubeconfig exists
 *   external — Kubespray runs with no plugin, then KubeForge applies a manifest
 */
const CNI_MATRIX = {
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
  // RKE2's rke2-calico chart also runs Calico through the Tigera operator.
  if (method === 'RKE2' && cni === 'Calico') return 'calico-system';
  if (cni === 'Flannel' && method !== 'Kubespray') return 'kube-flannel';
  return 'kube-system';
}

function cniHealthQuery(project: any = {}) {
  const selector = CNI_SELECTORS[project.cni as string];
  if (!selector) return null;
  return `-n ${cniNamespace(project.provisioningMethod, project.cni)} get pods -l ${selector} --no-headers`;
}

function cniSupport(method: any, cni: any) {
  const matrix = CNI_MATRIX as unknown as Record<string, Record<string, Record<string, unknown>>>;
  const entry = (matrix[String(method)] || {})[String(cni)];
  if (!entry) return null;
  return { ...entry };
}

function validateDistribution(project: any = {}) {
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
function repairTarget({ method, err = {}, vms = [] }: any = {}) {
  const usable = (vms || []).filter(Boolean);
  const fallback = usable.find((v: any) => v.role === 'Control Plane') || usable[0] || null;
  // Kubespray failures name the host Ansible failed on; controller-side
  // failures (kubespray-runner) fall back to the control plane.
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
const VALIDATION_ISSUE_KEYS = {
  'control-plane-reachable': 'cluster-control-plane-unreachable',
  'kubeconfig-selected': 'cluster-kubeconfig-missing',
  'distribution-service': 'cluster-service-not-running',
  'node-readiness': 'cluster-node-not-ready',
  coredns: 'cluster-coredns-not-ready',
  'pod-health': 'cluster-pod-not-healthy',
  'service-networking': 'cluster-service-networking-failed',
};

function validationIssueKey({ method, cni, key, detail = '' }: any = {}) {
  if (key === 'cni-health') {
    return repairIssueKey({ method, cni, output: detail })
      || 'cluster-cni-not-ready';
  }
  return (VALIDATION_ISSUE_KEYS as Record<string, string>)[String(key)] || 'cluster-validation-failed';
}

function repairIssueKey({ method, cni, output = '', command = '' }: any = {}) {
  const text = `${command || ''}\n${output || ''}`.toLowerCase();

  // Failures every method shares. Checked first: install output often also
  // mentions "calico"/"cni", which would otherwise route a package or naming
  // problem to the CNI playbook.
  if (/unable to locate package (kubelet|kubeadm|kubectl)|package '(kubelet|kubeadm|kubectl)' has no installation candidate/.test(text)) return 'kubernetes-apt-repo-missing';
  if (/a node with name|found a node with the same name|node password rejected|duplicate hostname|already exists in the cluster/.test(text)) return 'duplicate-node-name';

  if (method === 'RKE2') {
    if (/failed to pull image|image pull backoff|registry\.rancher\.com|containerd failed to pull/.test(text)) return 'rke2-image-pull-failed';
    if (/token mismatch|ca cert hash|failed to get ca certs|node-token/.test(text)) return 'rke2-token-mismatch';
    if (/config\.yaml|invalid token|server address|node-type/.test(text)) return 'rke2-config-invalid';
    if (/cni|calico|cilium|flannel|canal|weave|multus|\/etc\/cni\/net\.d/.test(text)) return 'rke2-cni-conflict';
    if (/rke2-server|rke2-agent|systemctl enable --now rke2/.test(text)) return 'rke2-service-not-running';
    if (/pod ?cidr|kube_pods_subnet|network is already allocated/.test(text)) return 'cni-cidr-mismatch';
  }

  if (method === 'Kubespray') {
    if (/sudo \(become\) failed|missing sudo password|a password is required|privilege escalation prompt|incorrect sudo password|timeout \(\d+s\) waiting for privilege escalation/.test(text)) return 'kubespray-become-password-missing';
    if (/could not get lock \/var\/lib\/(dpkg|apt)|unable to acquire the dpkg frontend lock|dpkg was interrupted|is another process using it/.test(text)) return 'kubespray-apt-lock-held';
    if (/minimal_(master|node)_memory_mb|memory_mb.*less than|insufficient (memory|cpu)|ansible_memtotal_mb|ansible_processor_vcpus/.test(text)) return 'kubespray-insufficient-resources';
    if (/ansible must be between|is not supported by this version of kubespray|ensure minimum ansible version/.test(text)) return 'kubespray-ansible-version-unsupported';
    if (/download_file|failed to download|urlopen error|could not resolve host|temporary failure in name resolution/.test(text)) return 'kubespray-download-failed';
    if (/wait for etcd cluster to be healthy|etcd cluster is unavailable/.test(text)) return 'kubespray-etcd-unhealthy';
    if (/ensure kubelet is started|kubelet\.service: main process exited|unable to start service kubelet/.test(text)) return 'kubespray-kubelet-failed';
    if (/permission denied \(publickey\)|host key verification failed|ansible_ssh_private_key_file/.test(text)) return 'kubespray-ssh-auth-failed';
    // Generic reachability last: the error tail often carries an unrelated
    // unreachable line from another host after the real failure.
    if (/unreachable!|host unreachable over ssh|failed to connect to the host via ssh.*(timed out|no route|refused)|connection timed out during banner exchange|could not read the ssh host key/.test(text)) return 'kubespray-ansible-ssh-timeout';
    if (/python3.*(not found|missing)|python is required|ansible_python_interpreter/.test(text)) return 'kubespray-python-missing';
    if (/no hosts matched|undefined variable|hosts\.ini|ansible inventory|inventory/.test(text)) return 'kubespray-inventory-invalid';
    if (/cni|calico|cilium|flannel|canal|weave|crashloop/.test(text)) return 'kubespray-cni-deploy-failed';
    if (/pod ?cidr|kube_pods_subnet|network is already allocated/.test(text)) return 'cni-cidr-mismatch';
  }

  if (method === 'kubeadm') {
    if (/\[error port-(6443|10250|10257|10259|2379|2380)\]|\[error fileavailable--etc-kubernetes|\[error diravailable--var-lib-etcd\]/.test(text)) return 'kubeadm-already-initialized';
    if (/\[error cri\]|container runtime is not running/.test(text)) return 'container-runtime-not-running';
    if (/\[error swap\]|running with swap on is not supported/.test(text)) return 'swap-enabled';
    if (/fileContent--proc-sys-net-ipv4-ip_forward|ip_forward contents are not set to 1/i.test(text)) return 'sysctl-ip-forward';
    if (/fileContent--proc-sys-net-bridge-bridge-nf-call-iptables|bridge-nf-call-iptables does not exist/i.test(text)) return 'sysctl-bridge-nf-call-iptables';
    if (/\[error numcpu\]/.test(text)) return 'insufficient-cpu';
    if (/\[error mem\]/.test(text)) return 'insufficient-memory';
    if (/\[error imagepull\]|failed to pull image/.test(text)) return 'kubeadm-image-pull-failed';
    if (/kubelet isn't running or healthy|the kubelet is not running|wait-control-plane|cgroup driver/.test(text)) return 'kubeadm-kubelet-not-healthy';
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
function describeProvisioning(project: any = {}) {
  const support = cniSupport(project.provisioningMethod, project.cni);
  if (!support) return `${project.provisioningMethod || 'unknown'} with ${project.cni || 'unknown CNI'}`;
  const label = support.mode === 'builtin' ? support.value : `${support.value} (${support.mode})`;
  return `${project.provisioningMethod} with ${project.cni} → ${label}`;
}

export default {
  PROVISIONING_METHODS,
  SELECTABLE_PROVISIONING_METHODS,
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
export { SELECTABLE_PROVISIONING_METHODS };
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
