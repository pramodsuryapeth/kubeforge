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
  ['validation', /validation|not ready|crashloop|unhealthy/i],
  ['network', /port|connection|refused|timed out|firewall|unreachable|bind/i],
  ['dns', /dns|resolve|nslookup|could not resolve/i],
  ['service', /service|systemd|systemctl|inactive|daemon/i],
  ['package', /apt|dpkg|dnf|yum|rpm|package|repository/i],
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
