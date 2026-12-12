import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import sshClient from './sshClient.ts';
import mod_46 from './cryptoVault.ts';
import distribution from './kubernetesAdapters.ts';
import kubesprayRunner from './kubesprayRunner.ts';
const { getCredential } = mod_46;
const {
  CNI_MATRIX,
  KUBECONFIG_CANDIDATES,
  cniSupport,
  validateDistribution,
  repairIssueKey,
  repairTarget,
  describeProvisioning,
} = distribution;

class ProvisionError extends Error {
  vm: any;
  command: any;
  result: any;
  constructor(vm: any, command: any, result: any) {
    super(`Command failed on ${(vm && vm.name) || 'cluster'}: ${command}`);
    this.name = 'ProvisionError';
    this.vm = vm;
    this.command = command;
    this.result = result;
  }
}

interface RunOnOptions {
  sudo?: boolean;
  description?: string;
  /** Always run, even when a resume checkpoint says it already completed (steps whose output is used later). */
  rerun?: boolean;
  /** Output is a credential (join token / join command): never write it to the execution log. */
  secret?: boolean;
}

/**
 * Resume checkpoint for provisioning: ids of steps that already completed on
 * each host. After an approved fix, provisioning continues from the step that
 * failed instead of starting over from step 1. `signature` ties it to the
 * exact cluster plan; a different plan starts fresh.
 */
interface ProvisionCheckpoint {
  signature: string;
  done: string[];
}

function provisionStepId(vm: any, command: any, description?: string): string {
  const digest = crypto.createHash('sha1').update(String(command)).digest('hex').slice(0, 12);
  return `${vm && vm.name}|${description || ''}|${digest}`;
}

type LogFn = (entry: any) => void;

const COMMON_PREP = [
  { command: 'swapoff -a', rollback: 'swapon -a', description: 'Disable swap' },
  { command: "sed -i '/ swap / s/^/#/' /etc/fstab", rollback: null, description: 'Persist swap-disabled across reboots' },
  { command: 'modprobe overlay', rollback: null, description: 'Load overlay kernel module' },
  { command: 'modprobe br_netfilter', rollback: null, description: 'Load br_netfilter kernel module' },
  { command: 'sysctl -w net.ipv4.ip_forward=1', rollback: null, description: 'Enable IPv4 forwarding' },
  { command: 'sysctl -w net.bridge.bridge-nf-call-iptables=1', rollback: null, description: 'Enable bridged-traffic iptables visibility' },
];

/** The 10th address in the Service CIDR range (10.96.0.0/12 -> 10.96.0.10). */
function deriveClusterDNS(serviceCidr: any) {
  const base = String(serviceCidr || '10.96.0.0').split('/')[0] ?? '';
  const octets = base.split('.').map(Number);
  let n = (((octets[0] ?? 0) << 24) | ((octets[1] ?? 0) << 16) | ((octets[2] ?? 0) << 8) | (octets[3] ?? 0)) >>> 0;
  n = (n + 10) >>> 0;
  return [24, 16, 8, 0].map((shift) => (n >>> shift) & 255).join('.');
}

function mapCniForRke2(cni: any) {
  return (cniSupport('RKE2', cni) || {}).value || null;
}

function mapCniForKubespray(cni: any) {
  return (cniSupport('Kubespray', cni) || {}).value || null;
}

function homeDirFor(vm: any) {
  return vm.username === 'root' ? '/root' : `/home/${vm.username}`;
}

async function writeKubeconfigForUser(vm: any, sourcePath: any, runOn: any) {
  const home = homeDirFor(vm);
  if (home === '/root') return;
  await runOn(
    vm,
    `mkdir -p ${home}/.kube && cp ${sourcePath} ${home}/.kube/config && chown -R ${vm.username}:${vm.username} ${home}/.kube`,
    { description: `Make kubectl work for ${vm.username} from their own home directory` },
  );
}

/** Command sequence for a CNI KubeForge installs with a manifest, not the distribution's built-in plugin. */
function buildManifestCniCommands(project: any, kubeconfig: any) {
  const cni = project.cni;
  const kubectl = (args: any) => `export KUBECONFIG=${kubeconfig} && kubectl ${args}`;
  if (cni === 'Flannel') {
    return [
      { command: 'curl -fLO https://github.com/flannel-io/flannel/releases/latest/download/kube-flannel.yml', description: 'Download Flannel manifest' },
      { command: `sed -i "s#\\"Network\\": \\"10.244.0.0/16\\"#\\"Network\\": \\"${project.podCidr}\\"#" kube-flannel.yml`, description: 'Set Flannel pod CIDR' },
      { command: kubectl('apply -f kube-flannel.yml'), description: 'Apply Flannel CNI' },
    ];
  }
  if (cni === 'Weave') {
    const url = `https://reweave.azurewebsites.net/k8s/v1.30/net.yaml?env.IPALLOC_RANGE=${project.podCidr}`;
    return [{ command: kubectl(`apply -f "${url}"`), description: 'Apply Weave CNI (legacy community fork)' }];
  }
  return null;
}

async function applyManifestCni(project: any, vm: any, runOn: any, kubeconfig: any) {
  const steps = buildManifestCniCommands(project, kubeconfig);
  if (!steps) {
    throw new ProvisionError(vm, `apply ${project.cni} manifest`, {
      stdout: '',
      stderr: `No manifest path is defined for CNI "${project.cni}"`,
      code: 1,
    });
  }
  for (const step of steps) {
    // eslint-disable-next-line no-await-in-loop
    await runOn(vm, step.command, { description: step.description });
  }
}

function runOnFactory(onLog: any, checkpoint: ProvisionCheckpoint | null = null) {
  return async (vm: any, command: any, { sudo = true, description, rerun = false, secret = false }: RunOnOptions = {}) => {
    const stepId = provisionStepId(vm, command, description);
    if (checkpoint && !rerun && checkpoint.done.includes(stepId)) {
      onLog({
        time: new Date().toISOString(),
        host: vm.name,
        command: description || command,
        output: '[SKIP] already completed before the fix; resuming from the step that failed',
        stage: 'provisioning',
      });
      return { stdout: '', stderr: '', code: 0, skipped: true };
    }
    const credential = await getCredential(vm.credentialRef);
    if (!credential) throw new ProvisionError(vm, command, { stdout: '', stderr: `No credential for "${vm.credentialRef}"`, code: 1 });

    let result;
    try {
      result = await sshClient.withConnection(vm, credential, (conn: any) => sshClient.exec(conn, command, {
        sudo,
        password: credential.authType === 'password' ? credential.secret : null,
      }));
    } catch (err) {
      result = { stdout: '', stderr: err.message, code: 1 };
    }

    onLog({
      time: new Date().toISOString(),
      host: vm.name,
      command: description || command,
      output: secret
        ? (result.code === 0 ? '[OK] (secret value hidden)' : '[ERROR] command failed (output hidden: it may contain a secret)')
        : (result.code === 0 ? (result.stdout || '[OK]') : `[ERROR] ${result.stderr || result.stdout || 'command failed'}`),
      stage: 'provisioning',
    });

    if (result.code !== 0) throw new ProvisionError(vm, command, result);
    if (checkpoint && !checkpoint.done.includes(stepId)) checkpoint.done.push(stepId);
    return result;
  };
}

// ---------------------------------------------------------------------
// RKE2
// ---------------------------------------------------------------------

// Supply-chain safety: never pipe curl to sh. The official installer is
// downloaded to a temp file, its SHA-256 is verified against a pinned checksum,
// and only then executed. INSTALL_RKE2_VERSION pins the released artifacts;
// the installer itself verifies those artifacts' published sha256sum.
const RKE2_INSTALL_URL = process.env.RKE2_INSTALL_URL || 'https://get.rke2.io';
const RKE2_INSTALLER_SHA256 = (process.env.RKE2_INSTALLER_SHA256 || '45f5c14cd04aa3de4b164d5a7412113ab415bebbe5cbaa952448a5dabb57876a').toLowerCase();
const RKE2_VERSION = process.env.RKE2_VERSION || 'v1.30.6+rke2r1';

function rke2InstallCommand(type?: string): string {
  const t = type === 'agent' ? 'agent' : 'server';
  const env = t === 'agent' ? 'INSTALL_RKE2_TYPE="agent" ' : '';
  return [
    'set -euo pipefail',
    'kf_tmp="$(mktemp -d)"; trap \'rm -rf "$kf_tmp"\' EXIT',
    `curl -fsSL "${RKE2_INSTALL_URL}" -o "$kf_tmp/rke2-install.sh"`,
    `echo "${RKE2_INSTALLER_SHA256}  $kf_tmp/rke2-install.sh" | sha256sum -c -`,
    `${env}INSTALL_RKE2_VERSION="${RKE2_VERSION}" sh "$kf_tmp/rke2-install.sh"`,
  ].join('\n');
}

/**
 * Address other nodes use to reach this VM: the private IP set on the host, else
 * the one discovery found when the connect IP is a NAT'ed cloud public IP, else
 * the connect IP. KubeForge itself always connects to vm.ip.
 */
function clusterIp(project: any, vm: any): string {
  const fact = project && project.discovery && project.discovery[vm.name];
  return String(vm.privateIp || (fact && fact.natDetected && fact.privateIp) || vm.ip);
}

/** Public addresses that differ from the cluster address, for API certificate SANs. */
function publicSans(project: any, vms: any[]): string[] {
  return [...new Set(vms.filter((v) => clusterIp(project, v) !== v.ip).map((v) => String(v.ip)))];
}

function buildRke2ServerConfig(project: any) {
  const support = cniSupport('RKE2', project.cni);
  if (!support) throw new Error(`Unsupported RKE2 CNI "${project.cni}"`);
  const clusterDns = deriveClusterDNS(project.serviceCidr);
  const sans = publicSans(project, (project.vms || []).filter((v: any) => v.role === 'Control Plane'));
  const tlsSan = sans.length ? `tls-san:\n${sans.map((ip) => `  - ${ip}`).join('\n')}\n` : '';
  return `cni: ${support.value}\ncluster-cidr: ${project.podCidr}\nservice-cidr: ${project.serviceCidr}\ncluster-dns: ${clusterDns}\n${tlsSan}`;
}

function buildRke2NodeConfig(primaryIp: any, token: any, nodeName?: string) {
  return `server: https://${primaryIp}:9345\ntoken: ${token}\n${nodeNameLine(nodeName)}`;
}

/**
 * Kubernetes node name for a VM. RKE2 defaults to the OS hostname, and cloned
 * test VMs often share one (two VMs both called "pramod" -> the second node is
 * rejected when it joins). The project's VM name is unique per project, so it
 * becomes the node name; the VM's own hostname is left untouched.
 */
function rke2NodeName(vm: any): string {
  return String((vm && vm.name) || '')
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, '-')
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
    .slice(0, 63);
}

function nodeNameLine(nodeName?: string): string {
  return nodeName ? `node-name: ${nodeName}\n` : '';
}

async function provisionRKE2(project: any, vms: any, runOn: any) {
  const [primaryCP, ...restCP] = vms.filter((v: any) => v.role === 'Control Plane');
  const workers = vms.filter((v: any) => v.role === 'Worker');
  const primary = primaryCP || vms[0];
  if (!primary) throw new ProvisionError({ name: 'cluster' }, 'select RKE2 control plane', { stdout: '', stderr: 'No control-plane VM is available', code: 1 });

  const support = cniSupport('RKE2', project.cni);
  if (!support) throw new ProvisionError(primary, 'validate RKE2 CNI', { stdout: '', stderr: `Unsupported RKE2 CNI "${project.cni}"`, code: 1 });

  const serverConfig = buildRke2ServerConfig(project) + nodeNameLine(rke2NodeName(primary));
  const writeServerConfig = `mkdir -p /etc/rancher/rke2 && printf "${serverConfig.replace(/\n/g, '\\n')}" > /etc/rancher/rke2/config.yaml`;

  await runOn(primary, writeServerConfig, { description: `Configure RKE2 (cni: ${support.value})` });
  await runOn(primary, rke2InstallCommand('server'), { description: 'Install RKE2 server' });
  await runOn(primary, 'systemctl enable --now rke2-server', { description: 'Start RKE2 server' });
  await runOn(primary, 'ln -sf /var/lib/rancher/rke2/bin/kubectl /usr/local/bin/kubectl', { description: 'Link kubectl' });
  await runOn(primary, 'mkdir -p /root/.kube && cp /etc/rancher/rke2/rke2.yaml /root/.kube/config', { description: 'Write kubeconfig' });
  await writeKubeconfigForUser(primary, '/etc/rancher/rke2/rke2.yaml', runOn);
  const tokenResult = await runOn(primary, 'cat /var/lib/rancher/rke2/server/node-token', { description: 'Retrieve cluster join token', rerun: true, secret: true });
  const token = tokenResult.stdout.trim();

  if (support.mode === 'manifest') {
    await applyManifestCni(project, primary, runOn, '/etc/rancher/rke2/rke2.yaml');
  }

  for (const vm of restCP) {
    const cfg = buildRke2NodeConfig(clusterIp(project, primary), token, rke2NodeName(vm));
    // eslint-disable-next-line no-await-in-loop
    await runOn(vm, `mkdir -p /etc/rancher/rke2 && printf "${cfg.replace(/\n/g, '\\n')}" > /etc/rancher/rke2/config.yaml`, { description: 'Configure as additional control plane' });
    // eslint-disable-next-line no-await-in-loop
    await runOn(vm, rke2InstallCommand('server'), { description: 'Install RKE2 server' });
    // eslint-disable-next-line no-await-in-loop
    await runOn(vm, 'systemctl enable --now rke2-server', { description: 'Start RKE2 server' });
  }

  for (const vm of workers) {
    const cfg = buildRke2NodeConfig(clusterIp(project, primary), token, rke2NodeName(vm));
    // eslint-disable-next-line no-await-in-loop
    await runOn(vm, `mkdir -p /etc/rancher/rke2 && printf "${cfg.replace(/\n/g, '\\n')}" > /etc/rancher/rke2/config.yaml`, { description: 'Configure RKE2 agent' });
    // eslint-disable-next-line no-await-in-loop
    await runOn(vm, rke2InstallCommand('agent'), { description: 'Install RKE2 agent' });
    // eslint-disable-next-line no-await-in-loop
    await runOn(vm, 'systemctl enable --now rke2-agent', { description: 'Start RKE2 agent' });
  }
}

function uninstallRKE2(project: any, { vms, runOn }: any) {
  return (async () => {
    const cp = vms.filter((v: any) => v.role === 'Control Plane');
    const workers = vms.filter((v: any) => v.role === 'Worker');
    for (const vm of [...workers, ...cp]) {
      const script = vm.role === 'Worker' ? '/usr/local/bin/rke2-agent-uninstall.sh' : '/usr/local/bin/rke2-uninstall.sh';
      // eslint-disable-next-line no-await-in-loop
      await runOn(vm, `test -f ${script} && ${script} || echo "already removed"`, { description: 'Run RKE2 uninstall script' });
    }
  })();
}

function cleanupRKE2({ vms, runOn, warn }: any) {
  return (async () => {
    const cp = vms.filter((v: any) => v.role === 'Control Plane');
    const workers = vms.filter((v: any) => v.role === 'Worker');
    for (const vm of [...workers, ...cp]) {
      const script = vm.role === 'Worker' ? '/usr/local/bin/rke2-agent-uninstall.sh' : '/usr/local/bin/rke2-uninstall.sh';
      try {
        // eslint-disable-next-line no-await-in-loop
        await runOn(vm, `test -f ${script} && ${script} || true`, { description: 'Remove partial RKE2 state before retry' });
      } catch (err) {
        warn(vm.name, script, err);
      }
    }
  })();
}

// ---------------------------------------------------------------------
// kubeadm
// ---------------------------------------------------------------------

/** Pure command plan so the CNI matrix can be tested without SSH. */
function buildKubeadmCniCommands(project: any, kubeconfig = '/root/.kube/config') {
  const { cni, podCidr } = project;
  const call = (command: any, description: any) => ({ command, description });
  if (cni === 'Calico' || cni === 'Canal') {
    const steps = [
      call('kubectl apply --server-side --force-conflicts -f https://raw.githubusercontent.com/projectcalico/calico/v3.31.0/manifests/operator-crds.yaml', 'Install Calico operator CRDs'),
      call('kubectl apply --server-side --force-conflicts -f https://raw.githubusercontent.com/projectcalico/calico/v3.31.0/manifests/tigera-operator.yaml', 'Install Calico Tigera operator'),
      call('curl -O https://raw.githubusercontent.com/projectcalico/calico/v3.31.0/manifests/custom-resources.yaml', 'Download Calico custom-resources.yaml'),
      call(`sed -i "s#192.168.0.0/16#${podCidr}#" custom-resources.yaml`, 'Set Calico pod CIDR'),
      call('kubectl apply -f custom-resources.yaml', `Apply ${cni} custom resources`),
    ];
    if (cni === 'Canal') {
      steps.splice(4, 0, call("sed -i 's/encapsulation: IPIP/encapsulation: VXLANCrossSubnet/' custom-resources.yaml", 'Use VXLAN encapsulation for Canal'));
    }
    return steps;
  }
  if (cni === 'Cilium') {
    return [
      call('curl -L --fail --remote-name-all https://github.com/cilium/cilium-cli/releases/latest/download/cilium-linux-amd64.tar.gz', 'Download Cilium CLI'),
      call('tar xzvf cilium-linux-amd64.tar.gz -C /usr/local/bin', 'Install Cilium CLI'),
      call(`cilium install --set ipam.mode=cluster-pool --set ipam.operator.clusterPoolIPv4PodCIDRList="${podCidr}"`, 'Install Cilium CNI'),
    ];
  }
  return buildManifestCniCommands(project, kubeconfig);
}

/**
 * Kubernetes minor release for the pkgs.k8s.io repository ("v1.30"). kubelet,
 * kubeadm and kubectl are not in Ubuntu's archive: without this repository
 * apt fails with "Unable to locate package kubelet" on every retry.
 */
function kubernetesMinor(project: any): string {
  const wanted = String((project && project.kubernetesVersion) || process.env.KUBEADM_K8S_MINOR || 'v1.30');
  const match = /(\d+)\.(\d+)/.exec(wanted);
  return match ? `v${match[1]}.${match[2]}` : 'v1.30';
}

function kubernetesAptRepoCommand(project: any): string {
  const minor = kubernetesMinor(project);
  return [
    'set -e',
    'export DEBIAN_FRONTEND=noninteractive',
    'apt-get update -qq',
    'apt-get install -y -qq apt-transport-https ca-certificates curl gpg',
    'install -d -m 0755 /etc/apt/keyrings',
    `curl -fsSL https://pkgs.k8s.io/core:/stable:/${minor}/deb/Release.key | gpg --dearmor --yes -o /etc/apt/keyrings/kubernetes-apt-keyring.gpg`,
    `echo "deb [signed-by=/etc/apt/keyrings/kubernetes-apt-keyring.gpg] https://pkgs.k8s.io/core:/stable:/${minor}/deb/ /" > /etc/apt/sources.list.d/kubernetes.list`,
  ].join('\n');
}

/**
 * Ubuntu's containerd package defaults to the cgroupfs driver; kubelet uses
 * systemd. The mismatch keeps kubelet restarting and kubeadm init times out
 * waiting for the control plane.
 */
const CONTAINERD_SYSTEMD_CGROUP = [
  'set -e',
  'mkdir -p /etc/containerd',
  'containerd config default > /etc/containerd/config.toml',
  "sed -i 's/SystemdCgroup = false/SystemdCgroup = true/' /etc/containerd/config.toml",
  'systemctl restart containerd',
  'systemctl enable containerd',
].join('\n');

/** kubeadm init advertising the private address, with the public IP in the API certificate on cloud VMs. */
function kubeadmInitCommand(project: any, primaryCP: any): string {
  const parts = [`kubeadm init --pod-network-cidr=${project.podCidr} --service-cidr=${project.serviceCidr}`];
  const nodeName = rke2NodeName(primaryCP);
  if (nodeName) parts.push(`--node-name=${nodeName}`);
  const address = clusterIp(project, primaryCP);
  if (address !== primaryCP.ip) parts.push(`--apiserver-advertise-address=${address}`);
  const sans = publicSans(project, [primaryCP]);
  if (sans.length) parts.push(`--apiserver-cert-extra-sans=${sans.join(',')}`);
  return parts.join(' ');
}

async function provisionKubeadm(project: any, vms: any, runOn: any) {
  const [primaryCP, ...restCP] = vms.filter((v: any) => v.role === 'Control Plane');
  const workers = vms.filter((v: any) => v.role === 'Worker');
  if (!primaryCP) throw new ProvisionError({ name: 'cluster' }, 'select kubeadm control plane', { stdout: '', stderr: 'No control-plane VM is available', code: 1 });

  for (const vm of [primaryCP, ...restCP, ...workers]) {
    // eslint-disable-next-line no-await-in-loop
    await runOn(vm, kubernetesAptRepoCommand(project), { description: `Add Kubernetes apt repository (pkgs.k8s.io ${kubernetesMinor(project)})` });
    // eslint-disable-next-line no-await-in-loop
    await runOn(vm, 'DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq containerd kubelet kubeadm kubectl && apt-mark hold kubelet kubeadm kubectl', { description: 'Install containerd + kubeadm/kubelet/kubectl' });
    // eslint-disable-next-line no-await-in-loop
    await runOn(vm, CONTAINERD_SYSTEMD_CGROUP, { description: 'Configure containerd (systemd cgroup driver)' });
    // eslint-disable-next-line no-await-in-loop
    await runOn(vm, 'systemctl enable --now kubelet', { description: 'Enable kubelet' });
  }

  // Idempotent: a node that already finished init is not initialised twice.
  await runOn(
    primaryCP,
    `if [ -f /etc/kubernetes/admin.conf ]; then echo "control plane already initialised"; else ${kubeadmInitCommand(project, primaryCP)}; fi`,
    { description: 'kubeadm init' },
  );
  await runOn(primaryCP, 'mkdir -p /root/.kube && cp -f /etc/kubernetes/admin.conf /root/.kube/config', { description: 'Write kubeconfig' });
  await writeKubeconfigForUser(primaryCP, '/etc/kubernetes/admin.conf', runOn);

  const cniSteps = buildKubeadmCniCommands(project);
  if (!cniSteps) {
    throw new ProvisionError(primaryCP, `apply ${project.cni} CNI`, {
      stdout: '', stderr: `No manifest path is defined for CNI "${project.cni}"`, code: 1,
    });
  }
  for (const step of cniSteps) {
    // eslint-disable-next-line no-await-in-loop
    await runOn(primaryCP, step.command, { description: step.description });
  }

  // kubeadm's own token command is the robust way to get a join command —
  // always one clean line, unlike scraping it out of `kubeadm init`'s
  // human-readable output (which varies by kubeadm version).
  const joinResult = await runOn(primaryCP, 'kubeadm token create --print-join-command', { description: 'Generate worker join command', rerun: true, secret: true });
  const joinCommand = joinResult.stdout.trim();
  if (!joinCommand.startsWith('kubeadm join')) {
    throw new ProvisionError(primaryCP, 'kubeadm token create --print-join-command', { stdout: joinResult.stdout, stderr: 'Unexpected output — expected a line starting with "kubeadm join"', code: 1 });
  }

  for (const vm of [...restCP, ...workers]) {
    const nodeName = rke2NodeName(vm);
    const join = `${joinCommand}${nodeName ? ` --node-name=${nodeName}` : ''}`;
    // eslint-disable-next-line no-await-in-loop
    await runOn(vm, `if [ -f /etc/kubernetes/kubelet.conf ]; then echo "node already joined"; else ${join}; fi`, { description: `kubeadm join (${nodeName || vm.name})`, secret: true });
  }
}

function uninstallKubeadm({ vms, runOn }: any) {
  return (async () => {
    const cp = vms.filter((v: any) => v.role === 'Control Plane');
    const workers = vms.filter((v: any) => v.role === 'Worker');
    for (const vm of [...workers, ...cp]) {
      // eslint-disable-next-line no-await-in-loop
      await runOn(vm, 'kubeadm reset -f && rm -rf /etc/cni/net.d ~/.kube', { description: 'kubeadm reset' });
    }
  })();
}

function cleanupKubeadm({ vms, runOn, warn }: any) {
  return (async () => {
    const cp = vms.filter((v: any) => v.role === 'Control Plane');
    for (const vm of cp) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await runOn(vm, 'kubeadm reset -f || true', { description: 'Reset partial kubeadm state before retry' });
      } catch (err) {
        warn(vm.name, 'kubeadm reset -f', err);
      }
    }
  })();
}

// ---------------------------------------------------------------------
// Kubespray
// ---------------------------------------------------------------------

function buildKubesprayGroupVars(project: any) {
  return [
    `kube_network_plugin: ${mapCniForKubespray(project.cni)}`,
    `kube_pods_subnet: ${project.podCidr}`,
    `kube_service_addresses: ${project.serviceCidr}`,
    // Safety on slow or flaky links: retry downloads more, and never print
    // secrets (tokens, certs) in task output.
    `download_retries: ${Number(process.env.KUBESPRAY_DOWNLOAD_RETRIES || 8)}`,
    'unsafe_show_logs: false',
    // Kubespray names each node after its inventory entry (the project VM
    // name), so duplicate OS hostnames cannot break the join.
    'override_system_hostname: true',
    'kubeconfig_localhost: false',
    // Lets kubectl reach the API through a cloud public IP without TLS errors.
    ...(() => {
      const sans = publicSans(project, (project.vms || []).filter((v: any) => v.role === 'Control Plane'));
      return sans.length ? ['supplementary_addresses_in_ssl_keys:', ...sans.map((ip) => `  - ${ip}`)] : [];
    })(),
    '',
  ].join('\n');
}

/** Generates a minimal Ansible inventory + CNI/CIDR group_vars from the VM list. */
function writeKubesprayInventory(project: any, vms: any, kubesprayPath: any) {
  const cp = vms.filter((v: any) => v.role === 'Control Plane');
  const workers = vms.filter((v: any) => v.role === 'Worker');
  const hostLine = (vm: any) => [
    `${vm.name} ansible_host=${vm.ip}`,
    `ip=${clusterIp(project, vm)}`,
    // access_ip is what other nodes use; on cloud VMs that is the private address.
    `access_ip=${clusterIp(project, vm)}`,
    vm.username ? `ansible_user=${vm.username}` : '',
    // Passwords and keys come only from kubesprayRunner's private secrets
    // inventory, never from this file in the shared /kubespray volume.
    vm.port ? `ansible_port=${vm.port}` : '',
  ].filter(Boolean).join(' ');

  const inventory = [
    '[kube_control_plane]',
    ...cp.map(hostLine),
    '',
    '[etcd]',
    ...cp.map((vm: any) => vm.name),
    '',
    '[kube_node]',
    ...workers.map(hostLine),
    '',
    '[k8s_cluster:children]',
    'kube_control_plane',
    'kube_node',
    '',
    '[all:vars]',
    'ansible_python_interpreter=/usr/bin/python3',
    '',
  ].join('\n');

  const inventoryDir = path.join(kubesprayPath, 'inventory', 'kubeforge');
  fs.mkdirSync(inventoryDir, { recursive: true });
  const inventoryPath = path.join(inventoryDir, 'hosts.ini');
  fs.writeFileSync(inventoryPath, inventory);

  const groupVarsDir = path.join(inventoryDir, 'group_vars', 'k8s_cluster');
  fs.mkdirSync(groupVarsDir, { recursive: true });
  fs.writeFileSync(path.join(groupVarsDir, 'k8s-cluster.yml'), buildKubesprayGroupVars(project));
  return inventoryPath;
}

function missingKubesprayPathError(onLog: any) {
  const stderr = 'KUBESPRAY_PATH is not set. With Docker Compose the kubespray-init service downloads Kubespray automatically into /kubespray. For a local backend, clone Kubespray, install its requirements, and set KUBESPRAY_PATH in backend/.env. See README.md.';
  if (onLog) onLog({ time: new Date().toISOString(), host: 'localhost', command: 'check KUBESPRAY_PATH', output: `[ERROR] ${stderr}`, stage: 'provisioning' });
  return new ProvisionError({ name: 'kubespray-controller' }, 'check KUBESPRAY_PATH', { stdout: '', stderr, code: 1 });
}

// Kubespray runs from this controller, not over SSH from the adapter, so
// `runOn` is unused here. It is still accepted to match provisionCluster's
// adapter contract; logging must use the real onLog, never runOn.
async function provisionKubespray(project: any, vms: any, runOn: any, onLog: any) {
  const kubesprayPath = process.env.KUBESPRAY_PATH;
  if (!kubesprayPath) throw missingKubesprayPathError(onLog);

  const support = cniSupport('Kubespray', project.cni);
  if (!support) {
    throw new ProvisionError({ name: 'kubespray-controller' }, 'validate Kubespray CNI', {
      stdout: '', stderr: `Unsupported Kubespray CNI "${project.cni}"`, code: 1,
    });
  }

  const inventoryPath = writeKubesprayInventory(project, vms, kubesprayPath);
  onLog({ time: new Date().toISOString(), host: 'localhost', command: `Generated inventory + group_vars (${describeProvisioning(project)}) at ${inventoryPath}`, output: '[OK]', stage: 'provisioning' });
  await runKubesprayPlaybook(project, vms, kubesprayPath, inventoryPath, ['cluster.yml'], onLog, 'cluster.yml');

  if (support.mode === 'external') {
    const controlPlane = vms.find((v: any) => v.role === 'Control Plane') || vms[0];
    if (!controlPlane) {
      throw new ProvisionError({ name: 'kubespray-controller' }, `apply ${project.cni} CNI`, {
        stdout: '', stderr: 'No control-plane host is available to apply the CNI manifest', code: 1,
      });
    }
    await applyManifestCni(project, controlPlane, runOn, '/etc/kubernetes/admin.conf');
  }
}

const vmFor = (vms: any[], host: string) => vms.find((v: any) => v.name === host) || null;

/**
 * Runs a Kubespray playbook through kubesprayRunner: private credentials,
 * verified host keys, a reachability + sudo check first, streamed progress and
 * a ProvisionError naming the host and task that failed.
 */
async function runKubesprayPlaybook(project: any, vms: any[], kubesprayPath: string, inventoryPath: string, playbookArgs: string[], onLog: any, label: string) {
  const controller = { name: 'kubespray-runner' };
  let ctx: any;
  try {
    ctx = await kubesprayRunner.prepareAnsible(vms);
  } catch (err: any) {
    onLog({ time: new Date().toISOString(), host: 'localhost', command: 'prepare Ansible (credentials, host keys)', output: `[ERROR] ${err.message}`, stage: 'provisioning' });
    throw new ProvisionError(controller, 'prepare Ansible', { stdout: '', stderr: err.message, code: 1 });
  }
  const inventories = ['-i', inventoryPath, '-i', ctx.secretsInventory];
  try {
    // 1. Every host reachable, Python present, sudo works: seconds, not an hour in.
    const ping = await kubesprayRunner.runAnsible('ansible', ['all', ...inventories, '-b', '-m', 'ansible.builtin.ping', '-f', '10'], ctx, { cwd: kubesprayPath, onLog, label: 'reachability check', timeoutMs: 5 * 60000 });
    if (ping.code !== 0) {
      const bad = ping.output.split('\n').filter((l: string) => /UNREACHABLE!|FAILED!/.test(l)).slice(0, 6).join('\n');
      const text = bad || ping.output.slice(-1500);
      const host = (text.match(/^(\S+) \| /m) || [])[1] || '';
      const sudo = /sudo|become|privilege|password is required|incorrect password/i.test(text);
      const message = `${sudo ? 'sudo (become) failed' : 'host unreachable over SSH'} before cluster.yml${host ? ` on ${host}` : ''}:\n${text}`;
      onLog({ time: new Date().toISOString(), host: host || 'cluster', command: 'ansible all -b -m ping', output: `[ERROR] ${message}`, stage: 'provisioning' });
      throw new ProvisionError(vmFor(vms, host) || controller, 'ansible reachability check', { stdout: '', stderr: message, code: 1 });
    }
    onLog({ time: new Date().toISOString(), host: 'cluster', command: 'ansible all -b -m ping (SSH + sudo on every host)', output: '[OK]', stage: 'provisioning' });

    // 2. The playbook itself.
    const command = `ansible-playbook -i <inventory> -b ${playbookArgs.join(' ')}`;
    const result = await kubesprayRunner.runAnsible('ansible-playbook', [...inventories, '-b', '--become-user=root', ...playbookArgs], ctx, { cwd: kubesprayPath, onLog, label });
    if (result.code !== 0) {
      const stderr = kubesprayRunner.describeAnsibleFailure(result, label);
      onLog({ time: new Date().toISOString(), host: 'cluster', command, output: `[ERROR] ${stderr.slice(0, 4000)}`, stage: 'provisioning' });
      const failed = result.failures[0];
      throw new ProvisionError((failed && vmFor(vms, failed.host)) || controller, failed ? `ansible task: ${failed.task}` : command, { stdout: '', stderr, code: result.code });
    }
    onLog({ time: new Date().toISOString(), host: 'cluster', command, output: result.recap || '[OK]', stage: 'provisioning' });
  } finally {
    ctx.cleanup();
  }
}

function uninstallKubespray(project: any, { vms, onLog }: any) {
  return (async () => {
    const kubesprayPath = process.env.KUBESPRAY_PATH;
    if (!kubesprayPath) throw new Error('KUBESPRAY_PATH is not set — cannot run the reset playbook');
    const inventoryPath = writeKubesprayInventory(project, vms, kubesprayPath);
    await runKubesprayPlaybook(project, vms, kubesprayPath, inventoryPath, ['reset.yml', '-e', 'reset_confirmation=yes'], onLog, 'reset.yml');
  })();
}

function cleanupKubespray(project: any, { vms, onLog }: any) {
  return (async () => {
    const kubesprayPath = process.env.KUBESPRAY_PATH;
    if (!kubesprayPath) {
      onLog({ time: new Date().toISOString(), host: 'localhost', command: 'check KUBESPRAY_PATH', output: '[WARN] cannot reset before retry: KUBESPRAY_PATH is not set', stage: 'provisioning' });
      return;
    }
    try {
      const inventoryPath = writeKubesprayInventory(project, vms, kubesprayPath);
      await runKubesprayPlaybook(project, vms, kubesprayPath, inventoryPath, ['reset.yml', '-e', 'reset_confirmation=yes'], onLog, 'reset.yml');
    } catch (err: any) {
      onLog({ time: new Date().toISOString(), host: 'cluster', command: 'ansible-playbook reset.yml', output: `[WARN] cleanup itself failed: ${err.message}`, stage: 'provisioning' });
    }
  })();
}

// ---------------------------------------------------------------------
// Adapter registry
// ---------------------------------------------------------------------

const ADAPTERS = {
  RKE2: {
    prepare: true,
    kubeconfigPaths: KUBECONFIG_CANDIDATES.RKE2,
    cniMap: CNI_MATRIX.RKE2,
    validateConfig: (project: any) => (cniSupport('RKE2', project.cni) ? [] : [`CNI "${project.cni}" is not supported on RKE2`]),
    repairIssueKey: (opts: any) => repairIssueKey({ ...opts, method: 'RKE2' }),
    repairTarget: (err: any, vms: any) => repairTarget({ method: 'RKE2', err, vms }),
    provision: provisionRKE2,
    uninstall: uninstallRKE2,
    cleanupBeforeRetry: cleanupRKE2,
  },
  kubeadm: {
    prepare: true,
    kubeconfigPaths: KUBECONFIG_CANDIDATES.kubeadm,
    cniMap: CNI_MATRIX.kubeadm,
    validateConfig: (project: any) => (cniSupport('kubeadm', project.cni) ? [] : [`CNI "${project.cni}" is not supported on kubeadm`]),
    repairIssueKey: (opts: any) => repairIssueKey({ ...opts, method: 'kubeadm' }),
    repairTarget: (err: any, vms: any) => repairTarget({ method: 'kubeadm', err, vms }),
    provision: provisionKubeadm,
    uninstall: uninstallKubeadm,
    cleanupBeforeRetry: cleanupKubeadm,
  },
  Kubespray: {
    prepare: false,
    kubeconfigPaths: KUBECONFIG_CANDIDATES.Kubespray,
    cniMap: CNI_MATRIX.Kubespray,
    validateConfig: (project: any) => [
      ...(cniSupport('Kubespray', project.cni) ? [] : [`CNI "${project.cni}" is not supported on Kubespray`]),
      // Kubespray sets each node's hostname to its VM name.
      ...(project.vms || []).filter((v: any) => !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(String(v.name || '')))
        .map((v: any) => `VM name "${v.name}" must be a lowercase hostname (letters, digits, '-') because Kubespray uses it as the node name`),
    ],
    repairIssueKey: (opts: any) => repairIssueKey({ ...opts, method: 'Kubespray' }),
    repairTarget: (err: any, vms: any) => repairTarget({ method: 'Kubespray', err, vms }),
    provision: provisionKubespray,
    uninstall: uninstallKubespray,
    cleanupBeforeRetry: cleanupKubespray,
  },
};

function getAdapter(method: any) {
  const table = ADAPTERS as Record<string, any>;
  return table[method] || null;
}

function warnFactory(onLog: any) {
  return (host: any, command: any, err: any) => onLog({
    time: new Date().toISOString(),
    host,
    command,
    output: `[WARN] cleanup itself failed: ${err.message}`,
    stage: 'provisioning',
  });
}

/** Entry point: validates the pair, states it in the log, prepares hosts, then delegates to the adapter. */
async function provisionCluster(
  project: any,
  { onLog = () => {}, vms = project.vms, checkpoint = null }: { onLog?: LogFn; vms?: any; checkpoint?: ProvisionCheckpoint | null } = {},
) {
  const configErrors = validateDistribution(project);
  if (configErrors.length) {
    throw new ProvisionError(vms[0] || { name: 'cluster' }, 'validate Kubernetes distribution', {
      stdout: '', stderr: configErrors.join('; '), code: 1,
    });
  }

  const adapter = getAdapter(project.provisioningMethod);
  if (!adapter) {
    throw new ProvisionError(vms[0] || { name: 'cluster' }, 'select provisioning adapter', {
      stdout: '', stderr: `Unknown provisioning method "${project.provisioningMethod}"`, code: 1,
    });
  }
  const adapterErrors = adapter.validateConfig(project);
  if (adapterErrors.length) {
    throw new ProvisionError(vms[0] || { name: 'cluster' }, `validate ${project.provisioningMethod} CNI`, {
      stdout: '', stderr: adapterErrors.join('; '), code: 1,
    });
  }

  onLog({
    time: new Date().toISOString(),
    host: 'cluster',
    command: '[PROVISION]',
    output: `Using ${describeProvisioning(project)} (as configured on this project)`,
    stage: 'provisioning',
  });
  const support = cniSupport(project.provisioningMethod, project.cni);
  if (support && support.warning) {
    onLog({
      time: new Date().toISOString(),
      host: 'cluster',
      command: '[PROVISION]',
      output: `CNI compatibility note: ${support.warning}`,
      stage: 'provisioning',
    });
  }

  if (checkpoint && checkpoint.done.length) {
    onLog({
      time: new Date().toISOString(),
      host: 'cluster',
      command: '[PROVISION]',
      output: `Resuming: ${checkpoint.done.length} step(s) already completed are skipped; continuing from the step that failed`,
      stage: 'provisioning',
    });
  }
  const runOn = runOnFactory(onLog, checkpoint);
  if (adapter.prepare) {
    for (const vm of vms) {
      for (const step of COMMON_PREP) {
        // eslint-disable-next-line no-await-in-loop
        await runOn(vm, step.command, { description: step.description });
      }
    }
  }

  await adapter.provision(project, vms, runOn, onLog);
  onLog({ time: new Date().toISOString(), host: 'cluster', command: '[PROVISION]', output: 'Kubernetes cluster provisioning completed successfully', stage: 'provisioning' });
}

async function uninstallCluster(project: any, { onLog = () => {}, vms = project.vms }: { onLog?: LogFn; vms?: any } = {}) {
  const adapter = getAdapter(project.provisioningMethod);
  if (!adapter) throw new Error(`Unknown provisioning method "${project.provisioningMethod}"`);
  await adapter.uninstall(project, { vms, onLog, runOn: runOnFactory(onLog) });
}

async function cleanupBeforeRetry(project: any, onLog: any, vms = project.vms) {
  const adapter = getAdapter(project.provisioningMethod);
  if (!adapter) return;
  await adapter.cleanupBeforeRetry(project, {
    vms,
    onLog,
    runOn: runOnFactory(() => {}), // swallow reset's own log lines — only the outcome matters
    warn: warnFactory(onLog),
  });
}

export default {
  ADAPTERS,
  getAdapter,
  ProvisionError,
  COMMON_PREP,
  deriveClusterDNS,
  mapCniForRke2,
  mapCniForKubespray,
  buildRke2NodeConfig,
  rke2NodeName,
  buildKubeadmCniCommands,
  buildManifestCniCommands,
  clusterIp,
  publicSans,
  kubeadmInitCommand,
  buildRke2ServerConfig,
  buildKubesprayGroupVars,
  writeKubesprayInventory,
  applyManifestCni,
  runOnFactory,
  provisionCluster,
  uninstallCluster,
  cleanupBeforeRetry,
};

export { ADAPTERS };
export { clusterIp };
export { publicSans };
export { kubeadmInitCommand };
export { kubernetesAptRepoCommand };
export { kubernetesMinor };
export { getAdapter };
export { ProvisionError };
export { COMMON_PREP };
export { deriveClusterDNS };
export { mapCniForRke2 };
export { mapCniForKubespray };
export { buildRke2ServerConfig };
export { buildRke2NodeConfig };
export { rke2NodeName };
export { buildKubeadmCniCommands };
export { buildManifestCniCommands };
export { buildKubesprayGroupVars };
export { writeKubesprayInventory };
export { applyManifestCni };
export { runOnFactory };
export { provisionCluster };
export { uninstallCluster };
export { cleanupBeforeRetry };
