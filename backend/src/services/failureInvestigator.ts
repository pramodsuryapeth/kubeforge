import crypto from 'crypto';
/**
 * Read-only details of the FIRST pod that is not healthy, for the AI's pod
 * reader (ai-service/app/pods.py): one pod at a time, so signs of different
 * pods are never mixed. $n = namespace, $p = pod.
 */
const FIRST_UNHEALTHY_POD = `kubectl get pods -A --no-headers 2>/dev/null | awk '{split($3,r,"/"); if ($4!="Completed" && (r[1]!=r[2] || $4!="Running")) {print $1,$2; exit}}' | while read -r n p; do `;
/** Application logs may print credentials: masked on the host, before the text is sent or stored anywhere. */
const MASK_SECRETS = `sed -E -e 's/(bearer|basic) +[A-Za-z0-9._~+\\/=-]{8,}/\\1 ****/Ig' -e 's/((password|passwd|pwd|secret|token|api[_-]?key|credential)[A-Za-z_]*[^A-Za-z0-9]{1,4})[^[:space:],;"&]+/\\1****/Ig' -e 's#://[^/@[:space:]]+@#://****@#g'`;
export const UNHEALTHY_POD_EVIDENCE = [
  `${FIRST_UNHEALTHY_POD}kubectl describe pod -n "$n" "$p" 2>&1 | grep -E '^(Name|Namespace|Status):|(State|Reason|Message|Exit Code|Ready|Restart Count|Image|Limits|memory):|Warning |Killing ' | tail -60; done || true`,
  `${FIRST_UNHEALTHY_POD}(kubectl logs -n "$n" "$p" --previous --all-containers --tail=30 2>/dev/null || kubectl logs -n "$n" "$p" --all-containers --tail=30 2>&1) | ${MASK_SECRETS}; done || true`,
  `${FIRST_UNHEALTHY_POD}kubectl get endpoints -n "$n" 2>&1 | head -40; done || true`,
  `${FIRST_UNHEALTHY_POD}kubectl get rs -n "$n" -o custom-columns='REVISION:.metadata.annotations.deployment\\.kubernetes\\.io/revision,OWNER:.metadata.ownerReferences[0].name,IMAGE:.spec.template.spec.containers[0].image,MEMORY:.spec.template.spec.containers[0].resources.limits.memory' 2>&1 | head -40; done || true`,
];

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
    evidence: ['kubectl get pods -A -o wide 2>&1 | head -60 || true', ...UNHEALTHY_POD_EVIDENCE, 'kubectl get events -A --sort-by=.lastTimestamp 2>&1 | tail -40 || true'],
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

  // ---- Windows software installation. Keys match ai-service/kb/v1/windows.json.
  // Listed before the Linux install playbooks: several Windows messages also
  // contain generic words ("already in use", "insufficient") that a Linux
  // playbook would otherwise claim, and those Linux keys have no Windows entry.
  {
    os: 'windows',
    key: 'win-tomcat-java-missing', label: 'Java is missing or too old for Tomcat',
    patterns: [/java is not installed/i, /is below required java/i, /install a compatible jdk/i],
    evidence: [
      'Get-Command java.exe -ErrorAction SilentlyContinue | Select-Object Source,Version | Format-List | Out-String',
      "[Environment]::GetEnvironmentVariable('JAVA_HOME','Machine')",
      'Get-Command winget.exe -ErrorAction SilentlyContinue | Select-Object Source | Out-String',
    ],
  },
  {
    os: 'windows',
    key: 'win-tomcat-service-install-failed', label: 'Tomcat Windows service could not be registered',
    patterns: [/service\.bat failed for/i, /neither the java_home nor the jre_home/i],
    evidence: [
      "[Environment]::GetEnvironmentVariable('JAVA_HOME','Machine')",
      "Get-Service -Name 'Tomcat*' -ErrorAction SilentlyContinue | Select-Object Name,Status,StartType | Format-Table -AutoSize | Out-String",
    ],
  },
  {
    os: 'windows',
    key: 'win-docker-engine-not-running', label: 'Docker engine service is not running',
    patterns: [/pipe\/docker_engine/i, /is the docker daemon running/i],
    evidence: ['Get-Service -Name docker,com.docker.service -ErrorAction SilentlyContinue | Select-Object Name,Status,StartType | Format-Table -AutoSize | Out-String'],
  },
  {
    os: 'windows',
    key: 'win-reboot-pending', label: 'Windows needs a restart',
    patterns: [/exit code:? 3010\b/i, /a restart is required/i, /\breboot required\b/i, /requires a restart/i],
    evidence: [
      "Test-Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Component Based Servicing\\RebootPending'",
      '(Get-CimInstance Win32_OperatingSystem).LastBootUpTime',
    ],
  },
  {
    os: 'windows',
    key: 'win-iis-feature-missing', label: 'IIS Web Server role is missing',
    patterns: [/iis feature installation could not be verified/i, /command is unavailable: install-windowsfeature/i, /the term 'install-windowsfeature' is not recognized/i],
    evidence: [
      '(Get-CimInstance Win32_OperatingSystem).Caption',
      'Get-WindowsFeature -Name Web-Server -ErrorAction SilentlyContinue | Select-Object Name,InstallState | Out-String',
      'Get-WindowsOptionalFeature -Online -FeatureName IIS-WebServerRole -ErrorAction SilentlyContinue | Select-Object FeatureName,State | Out-String',
    ],
  },
  {
    os: 'windows',
    key: 'win-iis-site-not-started', label: 'IIS site exists but is stopped',
    patterns: [/final verification failed: site '.*' is not started/i],
    evidence: ['Get-Service WAS,W3SVC -ErrorAction SilentlyContinue | Select-Object Name,Status,StartType | Format-Table -AutoSize | Out-String'],
  },
  {
    os: 'windows',
    key: 'win-iis-duplicate-site', label: 'IIS site or binding already exists',
    patterns: [/0x800700b7/i, /duplicate configured iis binding/i],
    evidence: ['Import-Module WebAdministration -ErrorAction SilentlyContinue; Get-WebBinding | Select-Object ItemXPath,protocol,bindingInformation | Format-Table -AutoSize | Out-String'],
  },
  {
    os: 'windows',
    key: 'win-vcredist-missing', label: 'Visual C++ runtime is missing',
    patterns: [/vcruntime140/i, /msvcp140\.dll/i, /api-ms-win-crt/i, /0xc000007b/i],
    evidence: ["Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\VisualStudio\\14.0\\VC\\Runtimes\\x64' -ErrorAction SilentlyContinue | Select-Object Installed,Version | Out-String"],
  },
  {
    os: 'windows',
    key: 'win-pg-installer-failed', label: 'PostgreSQL (EDB) installer failed',
    patterns: [/edb installer exit code/i],
    evidence: ["Get-ChildItem -Path $env:TEMP -Filter '*postgres*.log' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1 | ForEach-Object { Get-Content -LiteralPath $_.FullName -Tail 40 } | Out-String"],
  },
  {
    os: 'windows',
    key: 'win-pg-initdb-failed', label: 'PostgreSQL initdb failed',
    patterns: [/initdb failed with exit code/i, /not an initialized postgresql cluster/i],
    evidence: ["Get-Service -Name 'postgresql*' -ErrorAction SilentlyContinue | Select-Object Name,Status | Format-Table -AutoSize | Out-String"],
  },
  {
    os: 'windows',
    key: 'win-pg-connection-failed', label: 'PostgreSQL is not accepting connections',
    patterns: [/postgresql admin connection failed/i, /final (admin connection|application-user) test failed/i],
    evidence: [
      "Get-Service -Name 'postgresql*' -ErrorAction SilentlyContinue | Select-Object Name,Status,StartType | Format-Table -AutoSize | Out-String",
      'Get-NetTCPConnection -State Listen -LocalPort 5432 -ErrorAction SilentlyContinue | Select-Object LocalAddress,OwningProcess | Out-String',
    ],
  },
  {
    os: 'windows',
    key: 'win-mysql-service-exists', label: 'A MySQL service already exists',
    patterns: [/mysql service\(s\) already exist/i],
    evidence: ["Get-CimInstance Win32_Service -Filter \"Name like 'MySQL%'\" -ErrorAction SilentlyContinue | Select-Object Name,State,PathName | Format-List | Out-String"],
  },
  {
    os: 'windows',
    key: 'win-not-elevated', label: 'The install ran without administrator rights',
    patterns: [/run (powershell|this script) (as administrator|from an elevated)/i, /new-netfirewallrule\s*:\s*access is denied/i, /requires elevation/i],
    evidence: ["whoami /groups | Select-String -Pattern 'S-1-5-32-544|Mandatory Label' | Out-String"],
  },
  {
    os: 'windows',
    key: 'win-nginx-config-invalid', label: 'NGINX configuration test failed',
    patterns: [/nginx configuration validation failed/i, /nginx: \[emerg\]/i],
    evidence: ["Get-ChildItem -Path 'C:\\ProgramData\\KubeForge\\nginx' -Recurse -Filter 'error.log' -ErrorAction SilentlyContinue | Select-Object -First 2 | ForEach-Object { Get-Content -LiteralPath $_.FullName -Tail 30 } | Out-String"],
  },
  {
    os: 'windows',
    key: 'win-nginx-not-healthy', label: 'NGINX is not answering on its port',
    patterns: [/nginx health check failed on port/i, /nginx process did not become healthy/i],
    evidence: [
      'Get-Process nginx -ErrorAction SilentlyContinue | Select-Object Id,StartTime,Path | Format-Table -AutoSize | Out-String',
      'Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Select-Object LocalPort,OwningProcess | Sort-Object LocalPort | Format-Table -AutoSize | Out-String',
    ],
  },
  {
    os: 'windows',
    key: 'win-robocopy-failed', label: 'Website files could not be copied',
    patterns: [/website copy failed with robocopy exit code/i],
    evidence: [],
  },
  {
    os: 'windows',
    key: 'win-disk-space-low', label: 'Not enough free disk space (Windows)',
    patterns: [/insufficient free (space|storage) (on|for) [a-z]:/i, /required (with|incl\.) 20% headroom/i, /there is not enough space on the disk/i],
    evidence: ["Get-PSDrive -PSProvider FileSystem | Select-Object Name,@{n='FreeGB';e={[math]::Round($_.Free/1GB,1)}} | Format-Table -AutoSize | Out-String"],
  },
  {
    os: 'windows',
    key: 'win-service-start-failed', label: 'A Windows service would not start',
    patterns: [/cannot be started due to the following error/i, /cannot start service/i, /error 10(53|67)\b/i],
    evidence: ["Get-WinEvent -FilterHashtable @{LogName='System';ProviderName='Service Control Manager';StartTime=(Get-Date).AddHours(-2)} -MaxEvents 15 -ErrorAction SilentlyContinue | Select-Object TimeCreated,Id,Message | Format-List | Out-String"],
  },

  // ---- Linux software installation
  {
    // The Tomcat installer verifies /manager/html after start and reports the
    // exact HTTP result. These are configuration problems of the instance
    // (tomcat-users.xml, manager context), never package/apt/network issues.
    key: 'inst-tomcat-manager-access', label: 'Tomcat Manager app is not accessible',
    patterns: [/tomcat manager rejected the configured username\/password/i, /tomcat manager on port \d+ denied access/i, /tomcat manager is not available on port/i],
    evidence: [
      'for f in /opt/tomcat-instances/*/conf/tomcat-users.xml /opt/*/tomcat-instances/*/conf/tomcat-users.xml; do [ -f "$f" ] && { echo "== $f"; head -c 400 "$f" | sed -E \'s/password="[^"]*"/password="***"/g\'; echo; }; done 2>/dev/null || true',
      'ls -la /opt/tomcat-instances/*/conf/Catalina/localhost 2>/dev/null || true',
    ],
  },
  {
    // Exit 141 = 128 + SIGPIPE(13). A script running under `set -o pipefail`
    // piped a producer into a reader that stops early (`awk '{...; exit}'`,
    // `head -1`, `grep -m1`/`-q`); the producer is killed writing to the closed
    // pipe and the whole pipeline "fails" although the value was read. This is
    // a script bug, not a network or package problem: retrying the download or
    // refreshing apt cannot fix it. Kept first because the failing command line
    // usually also mentions apt/curl and would otherwise match those playbooks.
    key: 'inst-script-sigpipe-exit-141', label: 'Script pipeline killed by SIGPIPE (exit 141)',
    patterns: [/\(exit 141\)/i, /exit(?:ed)? (?:with )?(?:code|status) 141\b/i, /\bsigpipe\b/i],
    evidence: [
      "bash -c 'set -o pipefail; yes | head -n1 >/dev/null; echo pipefail_sigpipe_rc=$?' 2>&1 || true",
      'apt-cache policy 2>/dev/null | head -n 5 || true',
    ],
  },
  // ---- Monitoring stack and Redis. The installer's own last line only says the
  // service did not come up; the cause (data owned by another uid, a held TSDB
  // lock, an unreadable config) is in the service journal. These playbooks fetch
  // it so the AI can match the real signature and corroborate it with host
  // evidence. Keys that are also KB ids are used only for distinctive messages.
  {
    key: 'prometheus-config-rejected', label: 'promtool rejected the Prometheus configuration',
    patterns: [/promtool rejected the generated configuration/i],
    evidence: ['tail -n 40 /opt/kubeforge/prometheus/logs/prometheus-*.log 2>/dev/null | tail -n 40 || true'],
    windowsEvidence: ["Get-ChildItem \"$env:ProgramData\\KubeForge\\prometheus\\logs\" -Filter 'install-*.log' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime | Select-Object -Last 1 | Get-Content -Tail 40"],
  },
  {
    key: 'inst-prometheus-not-ready', label: 'Prometheus did not become ready',
    patterns: [/prometheus did not become ready/i, /prometheus scheduled task .* did not start/i],
    evidence: [
      'journalctl -u prometheus.service -n 40 --no-pager 2>/dev/null || true',
      "D=$(grep -oE -- '--storage\\.tsdb\\.path=[^ ]+' /etc/systemd/system/prometheus.service 2>/dev/null | cut -d= -f2); ls -ln \"${D:-/var/lib/prometheus}\" 2>/dev/null | head -8; id prometheus 2>/dev/null || true",
    ],
    windowsEvidence: [
      "Get-ScheduledTaskInfo -TaskName 'KubeForge-Prometheus' -ErrorAction SilentlyContinue | Select-Object LastRunTime,LastTaskResult | Format-List | Out-String",
      "Get-Content \"$env:ProgramData\\KubeForge\\prometheus\\logs\\prometheus-service.log\" -Tail 30 -ErrorAction SilentlyContinue",
    ],
  },
  {
    key: 'grafana-admin-password-not-set', label: 'Grafana admin password could not be set',
    patterns: [/could not set the grafana admin password/i, /new grafana admin password was not accepted/i],
    evidence: ['ls -l /var/lib/grafana/grafana.db 2>/dev/null || true'],
    windowsEvidence: ["Get-ChildItem \"$env:ProgramFiles\\GrafanaLabs\\grafana\\data\" -Filter grafana.db -ErrorAction SilentlyContinue | Select-Object FullName,LastWriteTime | Format-List | Out-String"],
  },
  {
    key: 'inst-grafana-not-healthy', label: 'Grafana did not become healthy',
    patterns: [/grafana did not become healthy/i],
    evidence: [
      'journalctl -u grafana-server.service -n 40 --no-pager 2>/dev/null || true',
      'ls -ln /var/lib/grafana 2>/dev/null | head -8; id grafana 2>/dev/null || true',
    ],
    windowsEvidence: [
      'Get-Service -Name Grafana -ErrorAction SilentlyContinue | Select-Object Name,Status,StartType | Format-Table -AutoSize | Out-String',
      "Get-Content \"$env:ProgramFiles\\GrafanaLabs\\grafana\\data\\log\\grafana.log\" -Tail 30 -ErrorAction SilentlyContinue",
    ],
  },
  {
    key: 'inst-redis-not-answering', label: 'A Redis instance did not answer PING',
    patterns: [/redis instance \S+ did not answer ping/i],
    evidence: [
      "journalctl -u 'redis-*.service' -n 40 --no-pager 2>/dev/null || true",
      'ls -la /etc/redis-instances /etc/redis-instances/* 2>/dev/null | head -30 || true',
    ],
  },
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
    // A VM installed from an Ubuntu/Debian ISO keeps a `deb cdrom:` line in
    // sources.list. Once the installer media is detached, every apt-get update
    // fails on /cdrom/dists/.../Release. apt may report the same dead source as
    // `file:/cdrom`, and newer hosts use a deb822 `URIs: file:/cdrom` stanza, so
    // match every spelling. The visible symptom looks like a stale index or a
    // clock problem, so inspect the configured sources first and fix the
    // repository entry — refreshing the index alone can never succeed while the
    // dead source is still listed.
    key: 'inst-apt-cdrom-source', label: 'Stale apt cdrom repository source',
    patterns: [/\/cdrom\/dists\//i, /deb\s+cdrom:/i, /cdrom:\/\//i, /file:\/{1,3}cdrom/i, /could not read from (the )?cd-?rom/i, /failed to fetch cdrom:/i, /media change/i],
    evidence: [
      "grep -RInE 'cdrom:|file:/*/cdrom|^[[:space:]]*URIs:' /etc/apt/sources.list /etc/apt/sources.list.d 2>/dev/null || true",
      'cat /etc/apt/sources.list 2>/dev/null || true',
      'cat /etc/apt/sources.list.d/*.sources 2>/dev/null | head -80 || true',
      'ls -la /etc/apt/sources.list.d 2>/dev/null || true',
    ],
  },
  {
    key: 'inst-apt-stale-index', label: 'Package index is stale',
    patterns: [/unable to locate package/i, /has no installation candidate/i, /404 not found.*apt/i],
    evidence: [
      'ls -lt /var/lib/apt/lists 2>/dev/null | head -5 || true',
      "grep -RInE '^[[:space:]]*deb ' /etc/apt/sources.list /etc/apt/sources.list.d 2>/dev/null | head -40 || true",
    ],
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
    // Not the bare word "headroom": scripts print it in every healthy storage check.
    patterns: [/insufficient (free )?(space|storage)/i, /no space left on device/i, /headroom is required/i],
    evidence: ['df -h', 'du -sh /var/cache/apt /var/log 2>/dev/null || true'],
    windowsEvidence: ["Get-PSDrive -PSProvider FileSystem | Select-Object Name,@{n='FreeGB';e={[math]::Round($_.Free/1GB,1)}} | Format-Table -AutoSize | Out-String"],
  },
  {
    key: 'inst-port-in-use', label: 'Configured port is already in use',
    // Windows scripts report "TCP port 80 is already in use by PID 4"; the Linux
    // variants report "address already in use" or "another process". This must
    // stay ahead of the already-installed playbook: installer logs contain
    // benign "already exists; reusing it" lines (e.g. WildFly), and a concrete
    // bind failure is the real root cause even when both strings are present.
    patterns: [/already in use by (pid|another process)/i, /tcp port .*in use/i, /address already in use/i, /port .*in use/i, /did not listen on port/i],
    evidence: ['ss -ltnp 2>/dev/null || netstat -ltnp 2>/dev/null || true'],
    windowsEvidence: [
      'Get-NetTCPConnection -State Listen | Select-Object LocalPort,OwningProcess | Format-Table -AutoSize | Out-String',
      // PID 4 is HTTP.sys: show which URL reservations / services own the port.
      "netsh http show servicestate view=requestq | Select-String -Pattern 'Process IDs|Registered URLs|HTTP://|HTTPS://' | Out-String",
    ],
  },
  {
    key: 'inst-software-already-installed', label: 'Software is already installed on the VM',
    // Scripts emit the explicit KF_ALREADY_INSTALLED sentinel when they stop
    // before making changes. Match plain "already installed/present" too so a
    // manually-run vendor script is still interpreted correctly. Do not match a
    // bare "already exists": that phrase appears in many benign reuse lines
    // ("service account already exists", "WildFly ... already exists; reusing it")
    // and would hide the actual failure. "already present on machine" is the
    // kubelet's normal line for a cached container image.
    patterns: [/KF_ALREADY_INSTALLED/i, /\balready (installed|present)\b(?! on machine)/i],
    evidence: ['command -v nginx || true', 'systemctl is-active nginx 2>/dev/null || true'],
    windowsEvidence: ['Get-Command nginx.exe -ErrorAction SilentlyContinue | Select-Object Source | Format-Table -AutoSize | Out-String', "Get-Service -Name 'nginx*' -ErrorAction SilentlyContinue | Select-Object Name,Status | Format-Table -AutoSize | Out-String"],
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
    windowsEvidence: ["Get-Service -Name 'postgresql*' -ErrorAction SilentlyContinue | Select-Object Name,Status | Format-Table -AutoSize | Out-String"],
  },
  {
    key: 'inst-download-failed', label: 'Software download failed',
    patterns: [/download failed/i, /downloaded archive is empty/i, /checksum mismatch/i, /connection timed out/i, /extraction failed/i, /unexpected end of file/i],
    evidence: ['date -u', 'df -h', 'getent hosts archive.apache.org || true'],
    windowsEvidence: ['Get-Date -Format o', "Get-PSDrive -PSProvider FileSystem | Select-Object Name,@{n='FreeGB';e={[math]::Round($_.Free/1GB,1)}} | Format-Table -AutoSize | Out-String"],
  },
  {
    // Another MSI / Windows Update servicing operation holds the global
    // _MSIExecute mutex; a second installer fails with 1618. Reported by the
    // Windows preflight on fresh VMs that are still installing updates.
    key: 'win-msi-installer-busy', label: 'Windows Installer is busy with another installation',
    patterns: [/_MSIExecute/i, /\b1618\b/, /another installation is already in progress/i, /windows installer is busy/i],
    evidence: ["Get-Process msiexec,TiWorker,TrustedInstaller -ErrorAction SilentlyContinue | Select-Object Name,Id,StartTime | Format-Table -AutoSize | Out-String"],
  },
  {
    key: 'win-script-downloaded-not-executed', label: 'Windows script could not execute',
    patterns: [/script downloaded but failed to execute/i, /install task ended without reporting/i, /cannot find path .*(kubeforge|\\script)/i, /(kf-run|installation)\.ps1.*cannot find the file/i, /not recognized as the name of a cmdlet/i],
    evidence: ["Get-ChildItem '{{ROOT}}\\script' -ErrorAction SilentlyContinue | Select-Object Name,Length,LastWriteTime | Format-Table -AutoSize | Out-String"],
  },
  {
    key: 'win-execution-policy-blocked', label: 'PowerShell execution policy blocked the script',
    patterns: [/running scripts is disabled/i, /execution policy/i, /cannot be loaded because running scripts/i],
    evidence: ['Get-ExecutionPolicy -List | Format-Table -AutoSize | Out-String'],
  },
  {
    key: 'win-scheduled-task-failed', label: 'KubeForge scheduled task could not start',
    patterns: [/could not start the install task/i, /register-scheduledtask/i, /task is already registered/i, /(scheduledtask|schtasks|task scheduler).*access is denied/i],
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
function extractSignatures(value: any, limit = 8) {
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

function fillPlaceholders(items: any, issue: any) {
  return (items || []).map((command: any) => String(command)
    .replaceAll('{{ROOT}}', issue.root || '')
    .replaceAll('{{TASK}}', issue.task || ''));
}

/** Coarse task family used to keep scoped playbooks (e.g. Kerberos DC) out of other workflows. */
function taskFamily(input: any) {
  const raw = [input.software, input.task, input.issueKey, input.root].filter(Boolean).join(' ').toLowerCase();
  if (raw.includes('kerberos')) return 'kerberos';
  if (raw.includes('kubernetes') || raw.includes('rke2') || raw.includes('kubeadm') || raw.includes('kubespray')) return 'kubernetes';
  return 'software';
}

/**
 * @param {object} failure - { issueKey?, trustedKey?, label?, description?, command?, output?, os?, root?, task?, software? }
 * @returns {{key: string|null, label: string|null, signatures: string[], evidenceCommands: string[], fingerprint: string|null}}
 */
interface FailureInput {
  issueKey?: string;
  key?: string;
  trustedKey?: string;
  label?: string;
  description?: string;
  command?: string;
  output?: string;
  os?: string;
  root?: string;
  task?: string;
  software?: string;
  [key: string]: unknown;
}

/** A Windows host never gets Linux commands: without Windows evidence of its own, a playbook falls back to the defaults. */
function evidenceFor(playbook: any, os: string): string[] {
  if (os !== 'windows') return (playbook && playbook.evidence) || DEFAULT_LINUX_EVIDENCE;
  if (playbook && playbook.windowsEvidence) return playbook.windowsEvidence;
  const isWindowsPlaybook = playbook && (playbook.os === 'windows' || /^(win|kerberos-dc)-/.test(playbook.key));
  return (isWindowsPlaybook && playbook.evidence) || DEFAULT_WINDOWS_EVIDENCE;
}

function investigate(failure: FailureInput = {}) {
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
  const hostOs = input.os === 'windows' ? 'windows' : 'linux';
  const candidates = PLAYBOOKS.filter((p: any) => (!p.tasks || p.tasks.includes(family)) && (!p.os || p.os === hostOs));
  const playbook = candidates.find((p) => p.patterns.some((pattern) => pattern.test(haystack)));
  const key = input.trustedKey ? canonicalKey : ((playbook && playbook.key) || canonicalKey || null);
  const os = input.os === 'windows' ? 'windows' : 'linux';
  const evidenceCommands = fillPlaceholders(evidenceFor(playbook, os), input).filter(Boolean);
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

export default { investigate, extractSignatures, PLAYBOOKS, DEFAULT_LINUX_EVIDENCE, DEFAULT_WINDOWS_EVIDENCE };

export { investigate };
export { extractSignatures };
export { PLAYBOOKS };
export { DEFAULT_LINUX_EVIDENCE };
export { DEFAULT_WINDOWS_EVIDENCE };
