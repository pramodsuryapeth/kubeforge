/**
 * Guard rails for the optional free-form local-SLM path.
 *
 * The local model is allowed to WRITE probe and fix commands in this mode, but
 * its output is untrusted. Nothing here executes anything: this module only
 * decides whether a proposed command may be handed to the collector (probes)
 * or to the existing Safety Engine (fixes). A command rejected here always
 * falls back to the deterministic catalogue/playbook path.
 *
 * Validation is allow-list based, not blocked-word based. A command is accepted
 * only when the whole string matches a known shape, every argument is validated
 * against a bounded set or path rule, and the command matches the host OS.
 * Unknown commands wait for a human who sees the exact command.
 */
const MAX_PROBE_LENGTH = 240;
const MAX_FIX_LENGTH = 400;

const UNSAFE_CHARS = /[;&|`><$\\\n\r'"]/;
const SECRET_MATERIAL = /(-----BEGIN [A-Z ]*PRIVATE KEY-----)|((password|passwd|token|api[_-]?key|secret|access[_-]?key)\s*[=:]\s*['"]?[^\s'"]{6,})/i;
const SENSITIVE_PATH = /(credential|secret|password|token|\.env\b|\.aws\/|\.kube\/config|shadow|id_rsa|private[_-]?key|admin\.conf|\.key\b|\.pem\b|\.p12\b|\.pfx\b)/i;

const EXPECTED_FIELDS = {
  plan: new Set(['root_cause', 'explanation', 'steps', 'confidence', 'manual_review']),
  probe: new Set(['commands', 'confidence']),
  freeform: new Set(['root_cause', 'explanation', 'steps', 'confidence', 'manual_review']),
  review: new Set(['preferred_hypothesis_id', 'confidence_delta', 'notes', 'evidence_gaps']),
};

const ALLOWED_LINUX_SERVICES = new Set([
  'kubelet', 'containerd', 'docker', 'crio', 'rke2-server', 'rke2-agent',
  'k3s-server', 'k3s-agent', 'sshd', 'ssh', 'nginx', 'apache2', 'httpd',
  'chronyd', 'systemd-timesyncd', 'firewalld',
]);
const ALLOWED_WINDOWS_SERVICES = new Set([
  'w3svc', 'iisadmin', 'dns', 'netlogon', 'w32time', 'adws', 'rke2-server', 'nginx',
]);
const ALLOWED_LINUX_PACKAGES = new Set([
  'curl', 'wget', 'jq', 'git', 'socat', 'conntrack', 'ipset', 'ebtables',
  'ethtool', 'ca-certificates', 'apt-transport-https', 'gnupg', 'python3',
  'containerd.io', 'docker-ce', 'kubelet', 'kubeadm', 'kubectl',
]);
const ALLOWED_WINDOWS_FEATURES = new Set([
  'ad-domain-services', 'dns', 'rsat-ad-tools', 'iis-webserver',
  'web-server', 'web-mgmt-console', 'containers', 'iis-webserverrole', 'iis-managementconsole',
]);
// Services that KubeForge itself installs on Windows (see backend/scripts/windows).
const KUBEFORGE_WINDOWS_SERVICE = /^(?:tomcat-[a-z0-9_.-]{1,32}|postgresql-[a-z0-9_.-]{1,40}|mysql[0-9]{0,3}|com\.docker\.service|was)$/i;

function allowedWindowsService(name: string) {
  const lower = String(name || '').toLowerCase();
  return [...ALLOWED_WINDOWS_SERVICES].some((svc) => svc.toLowerCase() === lower) || KUBEFORGE_WINDOWS_SERVICE.test(lower);
}

/**
 * Windows fixes accepted from the model: start/restart/auto-start a known
 * service, or add a known Windows feature. Every form is additive or
 * reversible; parameters are parsed, never pattern-matched as free text.
 */
function windowsFixOk(exe: string, args: string[]) {
  const cmd = exe.toLowerCase();
  const flags = args.map((a) => a.toLowerCase());
  const named = (list: string[]) => ((list[0] || '').toLowerCase() === '-name' ? list.slice(1) : list);
  if (cmd === 'start-service' || cmd === 'restart-service') {
    const [service = '', ...extra] = named(args);
    return extra.length === 0 && allowedWindowsService(service);
  }
  if (cmd === 'set-service') {
    const [service = '', flag = '', value = '', ...extra] = named(args);
    return extra.length === 0 && allowedWindowsService(service)
      && flag.toLowerCase() === '-startuptype' && ['automatic', 'manual'].includes(value.toLowerCase());
  }
  if (cmd === 'install-windowsfeature') {
    const [features = '', ...extra] = named(args).filter((a) => a.toLowerCase() !== '-includemanagementtools');
    return extra.length === 0 && features !== '' && features.split(',').every((f) => ALLOWED_WINDOWS_FEATURES.has(f.toLowerCase()));
  }
  if (cmd === 'enable-windowsoptionalfeature') {
    const at = flags.indexOf('-featurename');
    const features = args[at + 1] || '';
    if (!flags.includes('-online') || at < 0 || !features) return false;
    const extra = flags.filter((f, i) => i !== at && i !== at + 1 && !['-online', '-all', '-norestart'].includes(f));
    return extra.length === 0 && features.split(',').every((f) => ALLOWED_WINDOWS_FEATURES.has(f.toLowerCase()));
  }
  return false;
}
const ALLOWED_MODULES = new Set(['br_netfilter', 'overlay', 'ip_vs', 'nf_conntrack']);
const ALLOWED_SYSCTLS = new Set([
  'net.ipv4.ip_forward', 'net.bridge.bridge-nf-call-iptables',
  'net.bridge.bridge-nf-call-ip6tables', 'vm.swappiness',
]);
const ALLOWED_PATH_PREFIXES = [
  '/etc/kubernetes/', '/etc/cni/', '/var/lib/kubelet/', '/opt/kubeforge/', '/tmp/kubeforge/',
];

const PATH = '/[A-Za-z0-9_./-]+';
const K8S_NAME = '[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?';
const NAMESPACE = '[a-z0-9](?:[a-z0-9-]*[a-z0-9])?';
const READ_ONLY_LINUX = [
  /^(?:uname|date|id|uptime|whoami)(?:\s+-[a-z]+)?$/i,
  /^(?:df|free)\s+-h$/i,
  /^ip\s+(?:addr|route|link)$/i,
  /^ss\s+-ltnp$/i,
  /^netstat\s+-tulpen$/i,
  new RegExp(`^(?:cat|stat)\\s+${PATH}$`, 'i'),
  new RegExp(`^head\\s+-n\\s+\\d{1,3}\\s+${PATH}$`, 'i'),
  new RegExp(`^tail\\s+-n\\s+\\d{1,3}\\s+${PATH}$`, 'i'),
  new RegExp(`^ls\\s+-la(?:\\s+${PATH})?$`, 'i'),
  /^ps\s+aux$/i,
  /^lsof\s+-i\s+:\d{1,5}$/i,
  /^(?:mount|lsblk)$/i,
  /^fdisk\s+-l$/i,
  /^systemctl\s+--failed$/i,
  /^systemctl\s+(?:status|is-active|is-enabled)\s+[a-z0-9@_.-]+$/i,
  /^journalctl\s+-u\s+[a-z0-9@_.-]+(?:\s+-n\s+\d{1,3})?$/i,
  new RegExp(`^kubectl\\s+get\\s+(?:pods|nodes|services|events)(?:\\s+-A|\\s+-n\\s+${NAMESPACE})?(?:\\s+-o\\s+(?:wide|json|yaml))?$`, 'i'),
  new RegExp(`^kubectl\\s+describe\\s+(?:pod|node|service)\\s+${K8S_NAME}(?:\\s+-n\\s+${NAMESPACE})?$`, 'i'),
  new RegExp(`^kubectl\\s+logs\\s+${K8S_NAME}(?:\\s+-n\\s+${NAMESPACE})?(?:\\s+--tail=\\d{1,4})?$`, 'i'),
  /^(?:crictl|docker)\s+(?:ps|images|info)$/i,
  /^dpkg\s+-l(?:\s+[a-z0-9+._-]+)?$/i,
  /^rpm\s+-q\s+[a-z0-9+._-]+$/i,
  /^apt-cache\s+policy\s+[a-z0-9+._-]+$/i,
  /^(?:timedatectl|chronyc\s+tracking)$/i,
  /^sysctl\s+[a-z0-9._-]+$/i,
  new RegExp(`^openssl\\s+x509\\s+-in\\s+${PATH}\\s+-noout\\s+-(?:dates|subject|issuer)$`, 'i'),
];

const READ_ONLY_WINDOWS = [
  /^Get-(?:NetTCPConnection|Process|Service|ComputerInfo|Date|ExecutionPolicy)(?:\s+-[A-Za-z]+\s+[A-Za-z0-9_.:-]+)*$/i,
  /^Test-(?:NetConnection|Path|NetworkConnection|NetworkPath)(?:\s+-[A-Za-z]+\s+[A-Za-z0-9_.:\\/-]+)*$/i,
  /^(?:whoami|\$PSVersionTable)$/i,
];

function asCommand(value: any, limit: any) {
  const text = String(value === undefined || value === null ? '' : value).trim();
  return text && text.length <= limit ? text : '';
}

function containsSecretMaterial(command: any) {
  return SECRET_MATERIAL.test(String(command || ''));
}

function commonChecks(text: any, limit: any) {
  return Boolean(
    text
    && text.length <= limit
    && !UNSAFE_CHARS.test(text)
    && !SECRET_MATERIAL.test(text)
    && !SENSITIVE_PATH.test(text)
    && !/\.\.\/|~\//.test(text),
  );
}

function allowedPath(path: any) {
  const text = String(path || '');
  return (
    text.length <= 200
    && !text.includes('..')
    && new RegExp(`^${PATH}$`).test(text)
    && ALLOWED_PATH_PREFIXES.some((prefix) => text.startsWith(prefix))
  );
}

/** Rejects model JSON with fields outside the published contract. */
function validateModelShape(value: any, kind: string) {
  const expected = EXPECTED_FIELDS[kind as keyof typeof EXPECTED_FIELDS];
  if (!expected || !value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.keys(value).every((key) => expected.has(key));
}

/** Only read-only, bounded, non-chained commands may be collected as probes. */
function isReadOnlyCommand(command: any, os = 'linux') {
  const text = asCommand(command, MAX_PROBE_LENGTH);
  if (!commonChecks(text, MAX_PROBE_LENGTH)) return false;
  const windows = String(os).toLowerCase() === 'windows';
  const patterns = windows ? READ_ONLY_WINDOWS : READ_ONLY_LINUX;
  if (!patterns.some((pattern) => pattern.test(text))) return false;
  if (!windows) {
    for (const match of text.matchAll(/\/[A-Za-z0-9_./-]+/g)) {
      if (!allowedPath(match[0])) return false;
    }
  }
  return true;
}

/** Validates a SLM probe list and caps it to the harness budget. */
function validProbeCommands(value: any, os = 'linux', limit = 2) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const chosen = [];
  for (const candidate of value) {
    const command = asCommand(candidate, MAX_PROBE_LENGTH);
    if (!command || seen.has(command) || !isReadOnlyCommand(command, os)) continue; // eslint-disable-line no-continue
    seen.add(command);
    chosen.push(command);
    if (chosen.length >= limit) break;
  }
  return chosen;
}

/** Free-form fix commands must fully match a reversible, context-bound shape. */
function isAllowlistedDynamicCommand(command: any, os = 'linux') {
  const text = asCommand(command, MAX_FIX_LENGTH);
  if (!commonChecks(text, MAX_FIX_LENGTH)) return false;
  const parts = text.split(/\s+/);
  const exe = parts[0];
  if (!exe) return false;
  const args = parts.slice(1);
  const arg = (index: number): string => args[index] ?? '';
  const windows = String(os).toLowerCase() === 'windows';

  if (windows) return windowsFixOk(exe, args);

  if (exe === 'systemctl') {
    return args.length === 2
      && ['restart', 'try-restart', 'reload', 'start', 'enable'].includes(arg(0))
      && ALLOWED_LINUX_SERVICES.has(arg(1));
  }
  if (exe === 'swapoff' || exe === 'swapon') return args.length === 1 && arg(0) === '-a';
  if (exe === 'modprobe') return args.length === 1 && ALLOWED_MODULES.has(arg(0));
  if (['apt-get', 'apt', 'dnf', 'yum'].includes(exe)) {
    return args.length >= 3 && arg(0) === 'install' && arg(1) === '-y'
      && args.slice(2).every((pkg) => ALLOWED_LINUX_PACKAGES.has(pkg));
  }
  if (exe === 'apk') {
    return args.length >= 2 && arg(0) === 'add'
      && args.slice(1).every((pkg) => ALLOWED_LINUX_PACKAGES.has(pkg));
  }
  if (exe === 'sysctl') {
    if (args.length !== 2 || arg(0) !== '-w' || !arg(1).includes('=')) return false;
    const [key = '', value = ''] = arg(1).split('=');
    return ALLOWED_SYSCTLS.has(key) && /^\d{1,8}$/.test(value);
  }
  if (exe === 'mkdir') return args.length === 2 && arg(0) === '-p' && allowedPath(arg(1));
  if (exe === 'touch') return args.length === 1 && allowedPath(arg(0));
  if (exe === 'chmod') {
    return args.length === 2 && /^[0-7]{3,4}$/.test(arg(0)) && allowedPath(arg(1));
  }
  if (exe === 'crictl' || exe === 'docker') {
    return args.length === 2 && arg(0) === 'pull'
      && /^[a-z0-9./_-]+(?::[a-z0-9._-]+)?$/.test(arg(1));
  }
  return false;
}

export default {
  MAX_PROBE_LENGTH,
  MAX_FIX_LENGTH,
  containsSecretMaterial,
  validateModelShape,
  isReadOnlyCommand,
  validProbeCommands,
  isAllowlistedDynamicCommand,
};

export { MAX_PROBE_LENGTH };
export { MAX_FIX_LENGTH };
export { containsSecretMaterial };
export { validateModelShape };
export { isReadOnlyCommand };
export { validProbeCommands };
export { isAllowlistedDynamicCommand };
