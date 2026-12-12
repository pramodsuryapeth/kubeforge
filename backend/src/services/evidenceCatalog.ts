/**
 * Catalog of safe, read-only follow-up probes.
 *
 * The first investigation collects a small playbook-specific evidence bundle.
 * When that is not enough for a confident diagnosis, this catalog lets the
 * harness choose a couple of additional probes based on the failure text. It
 * is deterministic, budgeted and never executes a fix or reads a secret.
 */
const CATALOG = [
  {
    // Repository configuration is the root cause of many apt failures that
    // look like a stale index. Read the configured sources before suggesting a
    // refresh, so a dead cdrom/mirror entry is fixed instead of retried.
    // Scoped to apt hosts: dnf/yum failures fall through to package-health.
    // First because the 'apt' tag is specific and must outrank generic
    // install/service probes.
    id: 'package-sources',
    tags: ['apt'],
    commands: [
      'grep -RInE "^[[:space:]]*(deb|deb-src)[[:space:]]|URIs:|cdrom:|file:/*/cdrom" /etc/apt/sources.list /etc/apt/sources.list.d 2>/dev/null | head -40 || true',
      'cat /etc/apt/sources.list 2>/dev/null || true',
      'cat /etc/apt/sources.list.d/*.sources 2>/dev/null | head -80 || true',
    ],
  },
  {
    id: 'cluster-pods',
    tags: ['kubernetes', 'cni', 'validation'],
    commands: [
      'kubectl get nodes -o wide 2>&1 || true',
      'kubectl get pods -A -o wide 2>&1 | head -60 || true',
      'kubectl get events -A --sort-by=.lastTimestamp 2>&1 | tail -40 || true',
    ],
  },
  {
    id: 'node-network',
    tags: ['network', 'cni', 'kubernetes'],
    commands: [
      'ip -br link 2>/dev/null || true',
      'ip route 2>/dev/null || true',
      'ss -ltnp 2>/dev/null || netstat -ltnp 2>/dev/null || true',
    ],
  },
  {
    id: 'systemd-health',
    tags: ['service', 'kubernetes', 'install'],
    commands: [
      'systemctl --failed --no-pager 2>/dev/null || true',
      'systemctl is-active kubelet containerd rke2-server rke2-agent 2>/dev/null || true',
      'journalctl -u kubelet -u rke2-server -u rke2-agent -n 80 --no-pager 2>/dev/null || true',
    ],
  },
  {
    // kubeadm hosts: package source, runtime config and kubelet state, read before any fix.
    id: 'kubeadm-node',
    tags: ['kubeadm'],
    commands: [
      'apt-cache policy kubelet kubeadm kubectl 2>&1 | head -20 || true',
      'cat /etc/apt/sources.list.d/kubernetes.list 2>/dev/null || echo "no kubernetes apt repository configured"',
      'containerd config dump 2>/dev/null | grep -n SystemdCgroup || echo "containerd config: SystemdCgroup not set"',
      'ls -la /etc/kubernetes /etc/kubernetes/manifests 2>&1 | head -30 || true',
      'journalctl -u kubelet -n 60 --no-pager 2>/dev/null || true',
    ],
  },
  {
    // Kubespray targets: what Ansible needs on every node.
    id: 'kubespray-node',
    tags: ['kubespray'],
    commands: [
      'command -v python3 && python3 --version 2>&1 || echo "python3 missing"',
      'sudo -n true 2>&1 && echo "passwordless sudo: yes" || echo "passwordless sudo: no"',
      'hostnamectl --static 2>&1; timedatectl 2>&1 | head -6',
      'getent hosts dl.k8s.io github.com registry.k8s.io 2>&1 || true',
      'ufw status 2>&1 || firewall-cmd --state 2>&1 || true',
      'df -h / /var 2>&1 | head -5',
    ],
  },
  {
    id: 'dns-resolution',
    tags: ['network', 'dns', 'download'],
    commands: [
      'cat /etc/resolv.conf 2>/dev/null || true',
      'getent hosts kubernetes.io 2>&1 || true',
      'ip route get 8.8.8.8 2>/dev/null || true',
    ],
  },
  {
    id: 'package-health',
    tags: ['package', 'install', 'download'],
    commands: [
      'ps -eo pid,comm,args | grep -E "apt|dpkg|dnf|yum" | grep -v grep || true',
      'dpkg --audit 2>/dev/null || true',
      'dnf repolist 2>/dev/null || yum repolist 2>/dev/null || true',
    ],
  },
  {
    id: 'disk-headroom',
    tags: ['disk', 'install', 'download'],
    commands: [
      'df -h 2>/dev/null || true',
      'du -sh /var/log /var/cache 2>/dev/null || true',
    ],
  },
  {
    id: 'time-sync',
    tags: ['time', 'kerberos', 'tls'],
    commands: [
      'timedatectl status 2>/dev/null || true',
      'chronyc tracking 2>/dev/null || true',
    ],
  },
  {
    id: 'windows-health',
    os: 'windows',
    tags: ['service', 'install', 'windows', 'kerberos'],
    commands: [
      'Get-Service | Where-Object {$_.Status -ne "Running"} | Select-Object Name,Status | Format-Table -AutoSize | Out-String',
      'Get-WinEvent -LogName System -MaxEvents 30 -ErrorAction SilentlyContinue | Select-Object TimeCreated,Id,Message | Format-Table -AutoSize | Out-String',
      'Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Select-Object LocalAddress,LocalPort,OwningProcess | Format-Table -AutoSize | Out-String',
    ],
  },
];

interface InvestigationLike {
  key?: string | null;
  label?: string | null;
  playbookId?: string | null;
  signatures?: string[] | null;
}

interface IssueLike {
  key?: string;
  label?: string;
  description?: string;
}

interface ContextLike {
  method?: string;
  stage?: string;
  software?: string;
  os?: string;
}

interface EvidenceLike {
  command?: string;
}

const TAGS: Array<[string, RegExp]> = [
  ['cni', /cni|calico|cilium|flannel|weave|canal|pod ?cidr|ipam|kube-proxy/i],
  ['kubernetes', /kube|rke2|kubeadm|kubespray|cluster|node|pod|etcd/i],
  ['kubeadm', /kubeadm|kubelet|pkgs\.k8s\.io|unable to locate package kube/i],
  ['kubespray', /kubespray|ansible|playbook|fatal: \[/i],
  ['validation', /validation|not ready|crashloop|unhealthy/i],
  ['network', /port|connection|refused|timed out|firewall|unreachable|bind/i],
  ['dns', /dns|resolve|nslookup|could not resolve/i],
  ['service', /service|systemd|systemctl|inactive|daemon/i],
  ['package', /apt|dpkg|dnf|yum|rpm|package|repository/i],
  ['apt', /\bapt\b|\bdpkg\b|cdrom|deb cdrom|file:\/{1,3}cdrom/i],
  ['download', /download|artifact|checksum|archive|curl|invoke-webrequest/i],
  ['disk', /disk|space|storage|headroom/i],
  ['time', /clock|time|tls|certificate|x509/i],
  ['kerberos', /kerberos|domain controller|ad ds|worker/i],
  ['install', /install|script|setup/i],
  ['windows', /powershell|winrm|scheduled task|execution policy|iis/i],
];

function tagsFor(investigation: InvestigationLike = {}, issue: IssueLike = {}, context: ContextLike = {}) {
  const text = [
    investigation.key, investigation.label, investigation.playbookId,
    issue.key, issue.label, issue.description,
    ...(investigation.signatures || []),
    context.method, context.stage, context.software,
  ].filter(Boolean).join('\n');
  const tags = new Set<string>();
  for (const [tag, pattern] of TAGS) {
    if (pattern.test(text)) tags.add(tag);
  }
  if (context.stage === 'validation') tags.add('validation');
  if (context.method === 'kerberos') tags.add('kerberos');
  if (context.os === 'windows') tags.add('windows');
  return tags;
}

/** Chooses up to `limit` probes that have not already been collected. */
function selectProbes({
  investigation = {}, issue = {}, context = {}, evidence = [], limit = 2,
}: {
  investigation?: InvestigationLike;
  issue?: IssueLike;
  context?: ContextLike;
  evidence?: EvidenceLike[];
  limit?: number;
} = {}) {
  const tags = tagsFor(investigation, issue, context);
  const os = context.os === 'windows' ? 'windows' : 'linux';
  const seen = new Set((evidence || []).map((item) => String(item && item.command || '').trim()));
  const chosen: string[] = [];

  for (const group of CATALOG) {
    if (group.os && group.os !== os) continue; // eslint-disable-line no-continue
    if (!group.tags.some((tag) => tags.has(tag))) continue; // eslint-disable-line no-continue
    for (const command of group.commands) {
      if (seen.has(command)) continue; // eslint-disable-line no-continue
      chosen.push(command);
      seen.add(command);
      if (chosen.length >= limit) return chosen;
    }
  }
  return chosen;
}

export default { CATALOG, selectProbes, tagsFor };

export { CATALOG };
export { selectProbes };
export { tagsFor };
