/**
 * Deterministic playbooks for failures where KubeForge AI deliberately returns
 * `manual_review` with no command.
 *
 * The AI is never allowed to invent a shell command for these cases. Every
 * executable step below is a fixed, allow-listed KubeForge playbook chosen from
 * the matched knowledge id. The browser never runs a shell command: the
 * backend either applies a safe playbook itself or shows the exact commands on
 * an approval card and applies them only after one explicit click.
 *
 * Cases that genuinely live outside the host (VM size, Vault credentials,
 * network/firewall, choosing a CIDR) return `external: true`. KubeForge still
 * collects the read-only inspection evidence automatically and offers a single
 * "done, continue" action that re-runs verification — no copy/paste command.
 */

const TERMINAL = new Set(['inst-software-already-installed']);

const PORT_CONFLICT = /^(inst-port-in-use|.*port-conflict|.*-port-in-use)$/i;

const EXTERNAL_EXACT = [
  'insufficient-cpu', 'insufficient-memory', 'cidr-conflict',
  'ssh-auth-failed', 'ssh-connection-refused-or-timeout', 'sudo-permission-denied',
  'host-key-verification-failed', 'kubeadm-join-parse-failure',
  'inst-pg-datadir-not-empty', 'inst-harbor-resources',
  'win-winrm-auth-failed', 'kerberos-dc-backend-unreachable',
  'kerberos-dc-config-incomplete', 'kerberos-dc-forest-reboot',
  'kerberos-dc-worker-transfer-failed', 'kerberos-dc-winrm-worker-failed',
  'kerberos-dc-unsupported-worker-os', 'rke2-config-invalid',
  'rke2-token-mismatch', 'rke2-image-pull-failed',
  'kubespray-inventory-invalid', 'kubespray-ssh-auth-failed',
  'kubeadm-cni-install-failed', 'control-plane-port-blocked',
  'cluster-control-plane-unreachable', 'cluster-kubeconfig-missing',
  'cluster-node-not-ready', 'cluster-pod-not-healthy',
  'cluster-service-networking-failed', 'cluster-validation-failed',
  'win-sid-account-mapping', 'kubeadm-certificate-expired',
  'etcd-cluster-unhealthy', 'flannel-subnet-conflict',
  'calico-ip-autodetection-wrong', 'cilium-privileged-mode-missing',
  'weave-secret-mismatch', 'coredns-upstream-failing',
  'kerberos-dns-forward-record-missing', 'rke2-airgap-mirror-missing',
  'kubespray-ansible-ssh-timeout', 'cluster-image-pull-backoff',
  'nginx-config-invalid', 'tomcat-config-invalid',
  'wildfly-config-invalid', 'mysql-config-invalid',
  'postgres-config-invalid', 'redis-config-invalid',
  'elasticsearch-config-invalid', 'harbor-config-invalid',
  'docker-config-invalid', 'jenkins-config-invalid',
  'rabbitmq-config-invalid', 'mongodb-config-invalid',
  'grafana-config-invalid', 'prometheus-config-invalid',
];

const EXTERNAL_PATTERNS = [
  /^.*-artifact-download-failed$/i,
  /^.*-cidr-mismatch$/i,
  /^.*-cni-install-failed$/i,
  /^.*-cni-health-failed$/i,
  /^.*-auth-failed$/i,
  /^ssh-/i,
  /^win-/i,
  /^host-key-/i,
  /^sudo-/i,
  /^kerberos-/i,
];

// Only names that are unambiguous KubeForge-managed units may be restarted.
const SOFTWARE_UNITS: Record<string, string> = {
  nginx: 'nginx', tomcat: 'tomcat', wildfly: 'wildfly', mysql: 'mysql',
  mariadb: 'mariadb', postgres: 'postgresql', postgresql: 'postgresql',
  redis: 'redis', elasticsearch: 'elasticsearch', harbor: 'harbor',
  docker: 'docker', jenkins: 'jenkins', rabbitmq: 'rabbitmq',
  mongodb: 'mongod', grafana: 'grafana', prometheus: 'prometheus',
};

interface PlaybookStep {
  action: any;
  description: any;
  command: any;
  rollback: string | null;
  destructive: boolean;
}

interface Playbook {
  title: string;
  reason: string;
  destructive?: boolean;
  external?: boolean;
  steps: PlaybookStep[];
  inspection: string[];
}

interface ResolvedPlaybook {
  id?: string | null;
  terminal?: boolean;
  port?: boolean;
  skipPrompt?: boolean;
  external?: boolean;
  destructive?: boolean;
  title: string;
  reason: string;
  steps?: PlaybookStep[];
  inspection?: string[];
}

interface Diagnosis {
  matched_id?: string;
  root_cause?: string;
  remediation_plan?: Array<{ description?: string }>;
  [key: string]: unknown;
}

function step(action: any, description: any, command: any, { rollback = null, destructive = false }: { rollback?: string | null; destructive?: boolean } = {}) {
  return { action, description, command, rollback, destructive };
}

/** Exact, fixed commands. No interpolation of AI text ever happens. */
const HOST_PLAYBOOKS: Record<string, Playbook> = {
  'inst-mariadb-conflict': {
    title: 'Remove conflicting MariaDB after backing it up',
    reason: 'MariaDB is installed where Oracle MySQL is required. KubeForge will back up /var/lib/mysql and remove the conflicting packages before retrying the install.',
    destructive: true,
    steps: [
      step('backup_data', 'Back up MariaDB data before removal',
        'set -e; TS=$(date +%Y%m%d%H%M%S); mkdir -p /var/backups/kubeforge; tar -C /var/lib -czf "/var/backups/kubeforge/mariadb-$TS.tgz" mysql 2>/dev/null || true',
        { destructive: true }),
      step('remove_conflict', 'Stop MariaDB and remove its packages',
        'systemctl stop mariadb 2>/dev/null || true; if command -v dnf >/dev/null; then dnf remove -y mariadb-server mariadb; else apt-get remove -y mariadb-server mariadb; fi',
        { destructive: true }),
    ],
    inspection: ['systemctl status mariadb --no-pager 2>&1 | head -30 || true'],
  },
  'rke2-service-not-running': {
    title: 'Restart the failed RKE2 service',
    reason: 'The RKE2 service failed. KubeForge will restart the RKE2 units and then re-run the check.',
    steps: [step('restart_service', 'Restart rke2-server and rke2-agent', 'systemctl restart rke2-server rke2-agent')],
    inspection: ['systemctl status rke2-server rke2-agent --no-pager 2>&1 | head -60 || true'],
  },
  'cluster-service-not-running': {
    title: 'Restart the Kubernetes node services',
    reason: 'A Kubernetes node service is inactive. KubeForge will restart kubelet and the container runtime, then re-run validation.',
    destructive: true,
    steps: [step('restart_service', 'Restart kubelet and containerd', 'systemctl restart containerd kubelet')],
    inspection: ['systemctl status kubelet containerd --no-pager 2>&1 | head -60 || true'],
  },
  'cluster-coredns-not-ready': {
    title: 'Restart CoreDNS',
    reason: 'CoreDNS is not Ready. KubeForge will restart its deployment and re-run validation.',
    steps: [step('restart_workload', 'Restart the CoreDNS deployment', 'kubectl -n kube-system rollout restart deploy/coredns')],
    inspection: ['kubectl -n kube-system get pods -l k8s-app=kube-dns -o wide 2>&1 || true'],
  },
  'metrics-server-not-ready': {
    title: 'Restart Metrics Server',
    reason: 'Metrics Server is not Ready. KubeForge will restart its deployment and re-run validation.',
    steps: [step('restart_workload', 'Restart the Metrics Server deployment', 'kubectl -n kube-system rollout restart deploy/metrics-server')],
    inspection: ['kubectl -n kube-system get pods -l k8s-app=metrics-server -o wide 2>&1 || true'],
  },
};

// Leftover CNI config files are a common install/setup failure. KubeForge backs
// them up first, then removes only CNI config files, after one explicit approval.
const CNI_CLEANUP_IDS = ['rke2-cni-conflict', 'kubeadm-cni-install-failed', 'cluster-cni-not-ready'];
const CNI_PLAYBOOK = {
  title: 'Back up and remove conflicting CNI config files',
  reason: 'More than one CNI is configured. KubeForge will back up /etc/cni/net.d, remove only its CNI config files, and then re-run the selected setup.',
  destructive: true,
  steps: [
    step('backup_cni', 'Back up the current CNI configuration',
      "set -e; TS=$(date +%Y%m%d%H%M%S); mkdir -p \"/var/backups/kubeforge/cni/$TS\"; cp -a /etc/cni/net.d/. \"/var/backups/kubeforge/cni/$TS/\" 2>/dev/null || true",
      { destructive: true }),
    step('remove_cni_conflicts', 'Remove leftover CNI config files',
      "find /etc/cni/net.d -maxdepth 1 -type f \\( -name '*.conf' -o -name '*.conflist' \\) -print -delete",
      { destructive: true }),
  ],
  inspection: ['ls -la /etc/cni/net.d 2>/dev/null || true'],
};
for (const id of CNI_CLEANUP_IDS) HOST_PLAYBOOKS[id] = CNI_PLAYBOOK;

function servicePlaybook(id: any, context: any) {
  const software = String(context.software || '').toLowerCase();
  const fromId = String(id).split('-')[0]?.toLowerCase() ?? '';
  const unit = SOFTWARE_UNITS[software] || SOFTWARE_UNITS[fromId];
  if (!unit) return null;
  return {
    title: `Start ${software || unit}`,
    reason: `${software || unit} is not running. KubeForge will enable and start its service, then re-run the install.`,
    steps: [step('start_service', `Enable and start ${unit}`, `systemctl enable --now ${unit}`)],
    inspection: [`systemctl status ${unit} --no-pager 2>&1 | head -40 || true`],
  };
}

function diskPlaybook(context: any) {
  const software = context.software || 'the software';
  return {
    title: 'Reclaim log and package-cache space',
    reason: `${software} could not install because the disk is full. KubeForge will vacuum old journal logs and clear the package cache, then retry.`,
    steps: [
      step('vacuum_logs', 'Vacuum system journal logs', 'journalctl --vacuum-size=200M 2>/dev/null || true'),
      step('clear_cache', 'Clear the package manager cache', 'apt-get clean 2>/dev/null || dnf clean all 2>/dev/null || yum clean all 2>/dev/null || true'),
    ],
    inspection: ['df -h 2>/dev/null || true'],
  };
}

function cidrPlaybook() {
  return {
    external: true,
    title: 'Choose a non-overlapping CIDR',
    reason: 'The configured network range overlaps another network. No host command can safely fix this: choose a free CIDR in the project settings, then KubeForge will verify and continue automatically.',
    inspection: ['ip route 2>/dev/null || true'],
  };
}

/** Resolve an AI manual-review result into a deterministic KubeForge playbook. */
function resolve(diagnosis: Diagnosis = {}, { context = {}, os = 'linux' }: { context?: Record<string, any>; os?: string } = {}): ResolvedPlaybook {
  const id = String(diagnosis.matched_id || '');
  const note = String((diagnosis.remediation_plan || []).map((s: any) => s.description).filter(Boolean).join('; ') || diagnosis.root_cause || '');

  if (TERMINAL.has(id)) {
    return { id, terminal: true, title: 'Already installed', reason: note, steps: [], inspection: [] };
  }
  if (PORT_CONFLICT.test(id)) {
    // installer.js renders the dedicated two-choice port prompt for this family.
    return { id, port: true, title: 'Port decision needed', reason: note, steps: [], inspection: [], skipPrompt: true };
  }
  if (HOST_PLAYBOOKS[id] && os !== 'windows') return { id, ...HOST_PLAYBOOKS[id] };
  if (os !== 'windows' && /^(inst-)?.*-service-not-started$|^.*-service-not-running$/i.test(id)) {
    const playbook = servicePlaybook(id, context);
    if (playbook) return { id, ...playbook };
  }
  if (os !== 'windows' && /-disk-headroom-low$/i.test(id)) return { id, ...diskPlaybook(context) };
  if (/cidr|subnet-conflict/i.test(id)) return cidrPlaybook();
  if (EXTERNAL_EXACT.includes(id) || EXTERNAL_PATTERNS.some((p) => p.test(id))) {
    return {
      id,
      external: true,
      title: 'External change required',
      reason: note || 'KubeForge AI could not find a safe host command for this failure.',
      steps: [],
      inspection: os === 'windows'
        ? ['Get-WinEvent -LogName System -MaxEvents 20 -ErrorAction SilentlyContinue | Select-Object -First 20 | Format-Table -AutoSize | Out-String']
        : ['systemctl --failed --no-pager 2>&1 | head -40 || true', 'ip route 2>/dev/null || true'],
    };
  }

  // Unknown manual review: collect safe evidence, then let the operator confirm
  // a retry. KubeForge still never asks the client to type or run a command.
  return {
    id: id || null,
    external: true,
    title: 'KubeForge AI needs a verified change',
    reason: note || 'No deterministic KubeForge playbook is available for this pattern.',
    steps: [],
    inspection: os === 'windows'
      ? ['Get-Service | Where-Object {$_.Status -ne "Running"} | Select-Object Name,Status | Format-Table -AutoSize | Out-String']
      : ['systemctl --failed --no-pager 2>&1 | head -40 || true'],
  };
}

export default { resolve, TERMINAL, PORT_CONFLICT, HOST_PLAYBOOKS };

export { resolve };
export { TERMINAL };
export { PORT_CONFLICT };
export { HOST_PLAYBOOKS };
