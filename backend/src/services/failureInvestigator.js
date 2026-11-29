/**
 * Turns messy command output into a compact, canonical failure description.
 *
 * KubeForge AI is retrieval-based, so its accuracy depends on knowing WHICH
 * known pattern this is. This module is the deterministic investigation step
 * before retrieval: it extracts distinctive error lines, maps them to a
 * knowledge-base id when there is an exact signature, and chooses the fewest
 * read-only commands worth collecting as evidence. It never applies a fix.
 */
const crypto = require('crypto');

const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

const DEFAULT_LINUX_EVIDENCE = ['uname -a', 'date -u', 'id', 'df -h', 'uptime'];
const DEFAULT_WINDOWS_EVIDENCE = [
  '$PSVersionTable.PSVersion.ToString()',
  'whoami',
  'Get-Date -Format o',
  'Get-ExecutionPolicy -Scope Process',
];

/**
 * `key` must match an id in ai-service/app/knowledge_base.py.
 * Patterns are deliberately specific: a broad match here would bypass the
 * confidence calibration and send the AI toward the wrong playbook.
 */
const PLAYBOOKS = [
  // ---- Kubernetes / Linux readiness
  {
    key: 'swap-enabled', label: 'Swap is enabled',
    patterns: [/\bswap\b/i, /swapon --show/i, /free -h/i],
    evidence: ['free -h', 'swapon --show', "grep -E '\\sswap\\s' /etc/fstab || true"],
  },
  {
    key: 'missing-br-netfilter', label: 'br_netfilter module not loaded',
    patterns: [/br_netfilter/i, /bridge-nf-call/i],
    evidence: ["lsmod | grep -E 'br_netfilter|Module'", 'cat /proc/sys/net/bridge/bridge-nf-call-iptables 2>/dev/null || true'],
  },
  {
    key: 'missing-overlay-module', label: 'overlay module not loaded',
    patterns: [/overlayfs?\b/i, /containerd storage driver/i],
    evidence: ["lsmod | grep -E 'overlay|Module'"],
  },
  {
    key: 'sysctl-ip-forward', label: 'IP forwarding is disabled',
    patterns: [/net\.ipv4\.ip_forward/i, /ip_forward.*\b0\b/i],
    evidence: ['sysctl -n net.ipv4.ip_forward 2>/dev/null || true'],
  },
  {
    key: 'sysctl-bridge-nf-call-iptables', label: 'bridge-nf-call-iptables is disabled',
    patterns: [/bridge-nf-call-iptables.*\b0\b/i],
    evidence: ['sysctl -n net.bridge.bridge-nf-call-iptables 2>/dev/null || true'],
  },
  {
    key: 'container-runtime-not-running', label: 'Container runtime is not running',
    patterns: [/containerd.*(inactive|dead|not found|failed)/i, /failed to get sandbox image/i, /cri socket/i],
    evidence: ['systemctl is-active containerd 2>/dev/null || true', 'systemctl list-unit-files containerd.service 2>/dev/null || true'],
  },
  {
    key: 'dns-resolution-failure', label: 'DNS resolution failed',
    patterns: [/could not resolve host/i, /temporary failure resolving/i, /name or service not known/i],
    evidence: ['cat /etc/resolv.conf', 'getent hosts kubernetes.io || true'],
  },
  {
    key: 'time-sync-drift', label: 'System clock is not synchronized',
    patterns: [/clock skew/i, /is not valid yet/i, /synchronized:\s*no/i, /tls handshake/i],
    evidence: ['timedatectl status 2>/dev/null || true', 'chronyc tracking 2>/dev/null || true'],
  },
  {
    key: 'existing-k8s-leftovers', label: 'Leftover Kubernetes state',
    patterns: [/\/etc\/kubernetes/i, /\/var\/lib\/etcd/i, /leftover.*(cluster|kubernetes)/i],
    evidence: ['ls -ld /etc/kubernetes /var/lib/etcd 2>&1 || true'],
  },

  // ---- Kubernetes distributions and CNI plugins
  {
    key: 'rke2-config-invalid', label: 'RKE2 config is invalid',
    patterns: [/\/etc\/rancher\/rke2\/config\.yaml/i, /rke2 (config|token|server address)/i, /invalid rke2 token/i],
    evidence: ['cat /etc/rancher/rke2/config.yaml 2>/dev/null || true', 'systemctl is-active rke2-server rke2-agent 2>/dev/null || true'],
  },
  {
    key: 'rke2-token-mismatch', label: 'RKE2 token or CA hash mismatch',
    patterns: [/rke2 agent/i, /token mismatch/i, /ca cert hash/i, /rke2-server token/i],
    evidence: ['cat /var/lib/rancher/rke2/server/node-token 2>/dev/null || true', 'journalctl -u rke2-agent -n 40 --no-pager 2>/dev/null || true'],
  },
  {
    key: 'rke2-image-pull-failed', label: 'RKE2 image pull failed',
    patterns: [/failed to pull image/i, /image pull backoff/i, /registry\.rancher\.com/i, /rke2.*images.*(failed|unable)/i],
    evidence: ['crictl images 2>/dev/null | head -20 || true', 'getent hosts registry.rancher.com || true'],
  },
  {
    key: 'rke2-service-not-running', label: 'RKE2 service is not running',
    patterns: [/rke2-server\.service/i, /rke2-agent\.service/i, /failed to start rke2/i],
    evidence: ['systemctl is-active rke2-server rke2-agent 2>/dev/null || true', 'journalctl -u rke2-server -u rke2-agent -n 60 --no-pager 2>/dev/null || true'],
  },
  {
    key: 'rke2-cni-conflict', label: 'RKE2 CNI conflict',
    patterns: [/rke2 cni/i, /\/etc\/cni\/net\.d/i, /rke2.*(calico|flannel|cilium|canal|weave|multus)/i],
    evidence: ['ls -la /etc/cni/net.d 2>/dev/null || true', 'grep -E "cni:" /etc/rancher/rke2/config.yaml 2>/dev/null || true'],
  },
  {
    key: 'kubespray-inventory-invalid', label: 'Kubespray inventory is invalid',
    patterns: [/kubespray inventory/i, /hosts\.ini/i, /no hosts matched/i, /ansible_python_interpreter/i, /(kube_control_plane|kube_node|etcd).*(missing|undefined)/i],
    evidence: ['hostname -f', 'python3 --version 2>&1 || true'],
  },
  {
    key: 'kubespray-python-missing', label: 'Python missing on a Kubespray host',
    patterns: [/\/usr\/bin\/python3: not found/i, /python is required/i, /ansible_python_interpreter/i],
    evidence: ['command -v python3 || true'],
  },
  {
    key: 'kubespray-ssh-auth-failed', label: 'Kubespray SSH authentication failed',
    patterns: [/permission denied \(publickey\)/i, /kubespray ssh/i, /host key verification failed/i, /ansible_ssh_private_key_file/i],
    evidence: ['ssh -o BatchMode=yes -o ConnectTimeout=5 localhost true 2>&1 || true'],
  },
  {
    key: 'kubespray-cni-deploy-failed', label: 'Kubespray CNI deployment failed',
    patterns: [/kubespray cni/i, /kube-system cni/i, /cni pod crashloop/i, /kubespray.*(calico|flannel|cilium|canal|weave)/i],
    evidence: ['kubectl -n kube-system get pods 2>/dev/null | head -20 || true'],
  },
  {
    key: 'kubeadm-cni-install-failed', label: 'kubeadm CNI installation failed',
    patterns: [/kubeadm.*(calico|cilium|flannel|weave|canal)/i, /tigera-operator/i, /calico custom-resources/i, /cilium install/i, /kube-flannel\.yml/i, /weave-net/i],
    evidence: ['kubectl get pods -A 2>/dev/null | head -30 || true', 'ls -la /etc/cni/net.d 2>/dev/null || true'],
  },
  {
    key: 'cni-cidr-mismatch', label: 'CNI pod CIDR mismatch',
    patterns: [/pod ?cidr/i, /ipam/i, /cluster-cidr/i, /kube_pods_subnet/i, /network is already allocated/i],
    evidence: ['kubectl get pods -A -o wide 2>/dev/null | head -30 || true', 'cat /etc/cni/net.d/*.conf 2>/dev/null || true'],
  },

  // ---- Post-provision validation (same harness, fresh read-only evidence)
  {
    key: 'cluster-control-plane-unreachable', label: 'Cluster API unreachable after provisioning',
    patterns: [/kubectl get nodes.*(failed|unauthorized|forbidden)/i, /connection to the server.*(refused|timed out)/i],
    evidence: ['command -v kubectl || true', 'ps -ef | grep -E "kube-apiserver|rke2-server" | grep -v grep || true'],
  },
  {
    key: 'cluster-kubeconfig-missing', label: 'Kubeconfig was not installed for the host user',
    patterns: [/no kubeconfig found in/i, /kubeconfig.*(missing|not found)/i],
    evidence: ["ls -l /etc/rancher/rke2/rke2.yaml /root/.kube/config /etc/kubernetes/admin.conf 2>&1 || true", 'echo "HOME=$HOME USER=$(id -un)"'],
  },
  {
    key: 'cluster-service-not-running', label: 'Kubernetes distribution service is inactive',
    patterns: [/(rke2-server|rke2-agent|kubelet).*inactive/i, /validation.*service.*fail/i],
    evidence: ['systemctl is-active rke2-server rke2-agent kubelet 2>/dev/null || true', 'journalctl -u rke2-server -u rke2-agent -u kubelet -n 40 --no-pager 2>/dev/null || true'],
  },
  {
    key: 'cluster-node-not-ready', label: 'Cluster nodes are not Ready',
    patterns: [/\d+\/\d+ Ready/i, /nodes? (is|are) not ready/i],
    evidence: ['kubectl get nodes -o wide 2>&1 || true', 'kubectl describe nodes 2>&1 | tail -80 || true'],
  },
  {
    key: 'cluster-coredns-not-ready', label: 'CoreDNS is not running',
    patterns: [/kube-dns pods not found/i, /coredns.*(pending|crashloop|imagepullbackoff)/i],
    evidence: ['kubectl -n kube-system get pods -l k8s-app=kube-dns -o wide 2>&1 || true', 'kubectl -n kube-system describe pods -l k8s-app=kube-dns 2>&1 | tail -60 || true'],
  },
  {
    key: 'cluster-cni-not-ready', label: 'Selected CNI pods are not running',
    patterns: [/(calico|cilium|flannel|weave|canal).*pods not found/i, /cni.*(not ready|crashloop)/i],
    evidence: ['ls -la /etc/cni/net.d 2>/dev/null || true', 'kubectl get pods -A -o wide 2>&1 | head -40 || true'],
  },
  {
    key: 'cluster-pod-not-healthy', label: 'Pods are unhealthy after provisioning',
    patterns: [/\d+ pod\(s\) not healthy/i, /pods? (are|is) not healthy/i],
    evidence: ['kubectl get pods -A -o wide 2>&1 | head -60 || true', 'kubectl get events -A --sort-by=.lastTimestamp 2>&1 | tail -40 || true'],
  },
  {
    key: 'cluster-service-networking-failed', label: 'Service networking check failed',
    patterns: [/kubectl get svc failed/i, /service networking.*fail/i],
    evidence: ['kubectl get svc -A 2>&1 || true', 'kubectl get endpoints -A 2>&1 | head -40 || true'],
  },
  {
    key: 'cluster-validation-failed', label: 'Cluster validation failed',
    patterns: [/cluster validation failed/i],
    evidence: ['kubectl get nodes -o wide 2>&1 || true', 'kubectl get pods -A 2>&1 | head -40 || true'],
  },

  // ---- Linux software installation
  {
    key: 'inst-apt-dpkg-lock', label: 'apt/dpkg lock is held',
    patterns: [/could not get lock/i, /waiting for cache lock/i, /dpkg lock/i, /unattended-upgrades/i],
    evidence: ["ps -eo pid,comm,args | grep -E 'apt|dpkg|unattended' | grep -v grep || true", 'fuser -v /var/lib/dpkg/lock-frontend 2>&1 || true'],
  },
  {
    key: 'inst-dpkg-interrupted', label: 'dpkg was interrupted',
    patterns: [/dpkg was interrupted/i, /half-configured/i, /dpkg --configure -a/i],
    evidence: ['dpkg --audit 2>/dev/null || true'],
  },
  {
    key: 'inst-apt-stale-index', label: 'Package index is stale',
    patterns: [/unable to locate package/i, /has no installation candidate/i, /404 not found.*apt/i],
    evidence: ['ls -lt /var/lib/apt/lists 2>/dev/null | head -5 || true'],
  },
  {
    key: 'inst-rpm-metadata', label: 'RPM repository metadata failed',
    patterns: [/failed to download metadata for repo/i, /cannot prepare internal mirrorlist/i, /repomd\.xml/i, /no more mirrors to try/i],
    evidence: ['dnf repolist 2>/dev/null || yum repolist 2>/dev/null || true'],
  },
  {
    key: 'inst-prereq-python3', label: 'python3 is missing',
    patterns: [/python3:?\s*(command not found|is required|not found)/i],
    evidence: ['command -v python3 || true'],
  },
  {
    key: 'inst-prereq-curl', label: 'curl is missing',
    patterns: [/curl:?\s*(command not found|is required|not found)/i],
    evidence: ['command -v curl || true'],
  },
  {
    key: 'inst-prereq-jq', label: 'jq is missing',
    patterns: [/jq:?\s*(command not found|is required|not found)/i],
    evidence: ['command -v jq || true'],
  },
  {
    key: 'inst-prereq-openssl', label: 'openssl is missing',
    patterns: [/openssl:?\s*(command not found|is required|bad decrypt)/i, /cannot decrypt worker-config/i],
    evidence: ['command -v openssl || true'],
  },
  {
    key: 'inst-insufficient-disk', label: 'Not enough free disk space',
    patterns: [/insufficient (free )?(space|storage)/i, /no space left on device/i, /headroom/i],
    evidence: ['df -h', 'du -sh /var/cache/apt /var/log 2>/dev/null || true'],
  },
  {
    key: 'inst-software-already-installed', label: 'Software is already installed on the VM',
    // Scripts emit the explicit KF_ALREADY_INSTALLED sentinel when they stop
    // before making changes. Match plain "already installed/present" too so a
    // manually-run vendor script is still interpreted correctly.
    patterns: [/KF_ALREADY_INSTALLED/i, /\balready (installed|present)\b/i, /\balready exists\b/i],
    evidence: ['command -v nginx || true', 'systemctl is-active nginx 2>/dev/null || true'],
    windowsEvidence: ['Get-Command nginx.exe -ErrorAction SilentlyContinue | Select-Object Source | Format-Table -AutoSize | Out-String', "Get-Service -Name 'nginx*' -ErrorAction SilentlyContinue | Select-Object Name,Status | Format-Table -AutoSize | Out-String"],
  },
  {
    key: 'inst-port-in-use', label: 'Configured port is already in use',
    // Windows scripts report "TCP port 80 is already in use by PID 4"; the Linux
    // variants report "address already in use" or "another process".
    patterns: [/already in use by (pid|another process)/i, /tcp port .*in use/i, /address already in use/i, /port .*in use/i, /did not listen on port/i],
    evidence: ['ss -ltnp 2>/dev/null || netstat -ltnp 2>/dev/null || true'],
    windowsEvidence: ['Get-NetTCPConnection -State Listen | Select-Object LocalPort,OwningProcess | Format-Table -AutoSize | Out-String'],
  },
  {
    key: 'inst-mariadb-conflict', label: 'MariaDB found where MySQL is required',
    patterns: [/mariadb/i, /not oracle mysql/i],
    evidence: ['systemctl is-active mariadb 2>/dev/null || true'],
  },
  {
    key: 'inst-pg-datadir-not-empty', label: 'PostgreSQL data directory is not empty',
    patterns: [/initdb: error/i, /data directory (exists|is not empty)/i, /postmaster\.pid/i],
    evidence: ['ls -la /var/lib/postgresql 2>/dev/null || true'],
  },
  {
    key: 'inst-download-failed', label: 'Software download failed',
    patterns: [/download failed/i, /downloaded archive is empty/i, /checksum mismatch/i, /connection timed out/i, /extraction failed/i, /unexpected end of file/i],
    evidence: ['date -u', 'df -h', 'getent hosts archive.apache.org || true'],
  },
  {
    key: 'win-script-downloaded-not-executed', label: 'Windows script could not execute',
    patterns: [/script downloaded but failed to execute/i, /install task ended without reporting/i, /cannot find (the file|path)/i, /not recognized as the name of a cmdlet/i],
    evidence: ["Get-ChildItem '{{ROOT}}\\script' -ErrorAction SilentlyContinue | Select-Object Name,Length,LastWriteTime | Format-Table -AutoSize | Out-String"],
  },
  {
    key: 'win-execution-policy-blocked', label: 'PowerShell execution policy blocked the script',
    patterns: [/running scripts is disabled/i, /execution policy/i, /cannot be loaded because running scripts/i],
    evidence: ['Get-ExecutionPolicy -List | Format-Table -AutoSize | Out-String'],
  },
  {
    key: 'win-scheduled-task-failed', label: 'KubeForge scheduled task could not start',
    patterns: [/could not start the install task/i, /register-scheduledtask/i, /task is already registered/i, /access is denied/i],
    evidence: ["Get-ScheduledTask -TaskName '{{TASK}}' -ErrorAction SilentlyContinue | Select-Object TaskName,State | Format-Table -AutoSize | Out-String"],
  },
  {
    key: 'win-download-transient-failure', label: 'Windows download failed',
    patterns: [/the request was aborted/i, /could not create ssl\/tls secure channel/i, /invoke-webrequest/i, /i\/o operation aborted/i, /connection was closed/i],
    evidence: ['[Net.ServicePointManager]::SecurityProtocol.ToString()'],
  },
  {
    key: 'win-sid-account-mapping', label: 'Docker bootstrap task could not map SYSTEM to a SID',
    patterns: [/no mapping between account names and security ids/i, /could not translate .*account/i, /the account name is invalid/i],
    evidence: [
      'whoami /user',
      'Get-ScheduledTask -TaskName ContainerBootstrap -ErrorAction SilentlyContinue | Format-List TaskName,State,Principal | Out-String',
      '(Get-CimInstance Win32_ComputerSystem).PartOfDomain',
    ],
  },

  // ---- Kerberos DC (Windows script driven by the backend).
  // `tasks` restricts these to Kerberos flows so a backend warning inside a
  // Docker/software install can never be diagnosed as a DC connectivity issue.
  {
    tasks: ['kerberos'],
    key: 'kerberos-dc-backend-unreachable', label: 'DC cannot reach the KubeForge backend',
    patterns: [/invoke-restmethod/i, /unable to connect to the remote server/i, /the operation has timed out/i, /backend .*unauthorized|401|bearer token/i, /could not resolve host|name or service not known/i],
    evidence: ["Get-Content '{{ROOT}}\\status\\dc-setup-status.json' -ErrorAction SilentlyContinue", "Get-Content '{{ROOT}}\\logs\\dc-setup.log' -Tail 60 -ErrorAction SilentlyContinue"],
  },
  {
    tasks: ['kerberos'],
    key: 'kerberos-dc-config-incomplete', label: 'Kerberos configuration is incomplete',
    patterns: [/backend response missing domain_fqdn/i, /must contain config_package/i, /missing username/i],
    evidence: ["Get-Content '{{ROOT}}\\status\\dc-setup-status.json' -ErrorAction SilentlyContinue"],
  },
  {
    tasks: ['kerberos'],
    key: 'kerberos-dc-ad-module-missing', label: 'AD DS deployment tools are unavailable',
    patterns: [/import-module addsdeployment/i, /was not loaded because no valid module file/i, /install-windowsfeature/i, /the term .*addsdeployment/i],
    evidence: ["Get-WindowsFeature -Name AD-Domain-Services,DNS -ErrorAction SilentlyContinue | Select-Object Name,InstallState | Format-Table -AutoSize | Out-String"],
  },
  {
    tasks: ['kerberos'],
    key: 'kerberos-dc-forest-reboot', label: 'Domain controller promotion needs a reboot',
    patterns: [/waiting_for_reboot/i, /promoting this server as a new forest/i, /install-addsforest/i, /rerun script after reboot/i],
    evidence: ["Get-Content '{{ROOT}}\\status\\dc-setup-status.json' -ErrorAction SilentlyContinue"],
  },
  {
    tasks: ['kerberos'],
    key: 'kerberos-dc-worker-transfer-failed', label: 'DC could not transfer config to a Linux worker',
    patterns: [/could not prepare destination on linux worker/i, /encrypted config transfer failed/i, /worker precheck failed/i, /permission denied \(publickey\)/i, /batchmode=yes/i],
    evidence: ["Get-Content '{{ROOT}}\\status\\dc-setup-status.json' -ErrorAction SilentlyContinue", "Get-Content '{{ROOT}}\\logs\\dc-setup.log' -Tail 60 -ErrorAction SilentlyContinue"],
  },
  {
    tasks: ['kerberos'],
    key: 'kerberos-dc-winrm-worker-failed', label: 'DC could not reach a Windows worker over WinRM',
    patterns: [/new-pssession/i, /transfer\/precheck failed to windows worker/i, /connecting to remote server failed/i, /winrm cannot process the request/i],
    evidence: ["Get-Content '{{ROOT}}\\status\\dc-setup-status.json' -ErrorAction SilentlyContinue"],
  },
  {
    tasks: ['kerberos'],
    key: 'kerberos-dc-unsupported-worker-os', label: 'Unsupported worker operating system',
    patterns: [/unsupported worker os/i],
    evidence: ["Get-Content '{{ROOT}}\\status\\dc-setup-status.json' -ErrorAction SilentlyContinue"],
  },
];

const SIGNAL_RE = /error|fail|fatal|cannot|can't|denied|not found|not loaded|unable|timed out|timeout|refused|conflict|lock|exception|missing|invalid|unsupported/i;

/** Keep distinctive lines, drop repeats and generic progress chatter. */
function extractSignatures(value, limit = 8) {
  const text = Array.isArray(value) ? value.join('\n') : String(value || '');
  const seen = new Set();
  const lines = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(ANSI, '').trim().slice(0, 400);
    if (line.length < 8 || seen.has(line.toLowerCase())) continue; // eslint-disable-line no-continue
    seen.add(line.toLowerCase());
    lines.push(line);
  }
  const scored = lines.map((line, index) => ({
    line,
    index,
    score: (SIGNAL_RE.test(line) ? 2 : 0) + Math.min(2, line.length / 80),
  }));
  return scored.sort((a, b) => b.score - a.score || b.line.length - a.line.length || a.index - b.index).slice(0, limit).map((x) => x.line);
}

function fillPlaceholders(items, issue) {
  return (items || []).map((command) => String(command)
    .replaceAll('{{ROOT}}', issue.root || '')
    .replaceAll('{{TASK}}', issue.task || ''));
}

/** Coarse task family used to keep scoped playbooks (e.g. Kerberos DC) out of other workflows. */
function taskFamily(input) {
  const raw = [input.software, input.task, input.issueKey, input.root].filter(Boolean).join(' ').toLowerCase();
  if (raw.includes('kerberos')) return 'kerberos';
  if (raw.includes('kubernetes') || raw.includes('rke2') || raw.includes('kubeadm') || raw.includes('kubespray')) return 'kubernetes';
  return 'software';
}

/**
 * @param {object} failure - { issueKey?, trustedKey?, label?, description?, command?, output?, os?, root?, task?, software? }
 * @returns {{key: string|null, label: string|null, signatures: string[], evidenceCommands: string[], fingerprint: string|null}}
 */
function investigate(failure = {}) {
  const input = failure || {};
  // Callers use both names: diff/preflight issues carry `key`, provisioning and
  // install failures carry `issueKey`. Accept either so a trusted canonical
  // check key is never lost just because of the field name.
  const canonicalKey = input.issueKey || input.key || null;
  const signatures = extractSignatures([
    input.description,
    input.command ? `command: ${input.command}` : '',
    input.output,
  ]);
  const haystack = [canonicalKey, input.label, input.description, input.command, ...signatures]
    .filter(Boolean).join('\n');
  const family = taskFamily(input);
  const candidates = PLAYBOOKS.filter((p) => !p.tasks || p.tasks.includes(family));
  const playbook = candidates.find((p) => p.patterns.some((pattern) => pattern.test(haystack)));
  const key = input.trustedKey ? canonicalKey : ((playbook && playbook.key) || canonicalKey || null);
  const os = input.os === 'windows' ? 'windows' : 'linux';
  const defaults = os === 'windows' ? DEFAULT_WINDOWS_EVIDENCE : DEFAULT_LINUX_EVIDENCE;
  const playbookEvidence = playbook
    ? ((os === 'windows' && playbook.windowsEvidence) ? playbook.windowsEvidence : playbook.evidence)
    : null;
  const evidenceCommands = fillPlaceholders(playbookEvidence || defaults, input).filter(Boolean);
  const fingerprint = signatures.length
    ? crypto.createHash('sha1').update(`${key || 'unknown'}:${signatures.slice(0, 3).join('|')}`).digest('hex').slice(0, 16)
    : null;

  return {
    key,
    label: (playbook && playbook.label) || input.label || null,
    signatures,
    evidenceCommands,
    fingerprint,
    playbookId: playbook ? playbook.key : null,
  };
}

module.exports = { investigate, extractSignatures, PLAYBOOKS, DEFAULT_LINUX_EVIDENCE, DEFAULT_WINDOWS_EVIDENCE };
