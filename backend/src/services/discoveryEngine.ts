import sshClient from './sshClient.ts';
import mod_35 from './cryptoVault.ts';
import type { AppError } from '../types.ts';
const { getCredential } = mod_35;

interface DiscoveryLogEntry {
  time: string;
  host: string;
  command: string;
  output: string;
  stage: string;
}

const COMMANDS = {
  os: "cat /etc/os-release | grep PRETTY_NAME | cut -d'\"' -f2",
  // Kubernetes names nodes after the hostname: cloned VMs that share one collide when they join.
  hostname: 'hostnamectl --static 2>/dev/null || hostname',
  kernel: 'uname -r',
  arch: 'uname -m',
  cpuCores: 'nproc',
  ramMb: "free -m | awk '/Mem:/ {print $2}'",
  swapMb: "free -m | awk '/Swap:/ {print $2}'",
  diskFreeGb: "df -BG --output=avail / | tail -1 | tr -dc '0-9'",
  brNetfilter: 'lsmod | grep -c br_netfilter',
  overlay: 'lsmod | grep -c overlay',
  sysctlBridge: 'sysctl -n net.bridge.bridge-nf-call-iptables 2>/dev/null',
  sysctlIpForward: 'sysctl -n net.ipv4.ip_forward 2>/dev/null',
  containerRuntime: 'systemctl is-active containerd 2>/dev/null || systemctl is-active docker 2>/dev/null || echo inactive',
  dns: 'curl -sI --max-time 5 https://kubernetes.io >/dev/null 2>&1 && echo ok || echo fail',
  k8sLeftovers: 'test -d /etc/kubernetes && echo yes || echo no',
  timeSynced: 'timedatectl show --property=NTPSynchronized --value 2>/dev/null',
  // Distribution-specific facts. All commands are read-only — discovery never
  // starts or installs anything, regardless of the selected provisioning method.
  rke2Service: "systemctl list-unit-files rke2-server.service rke2-agent.service 2>/dev/null | grep -E 'rke2-(server|agent)\\.service' || true",
  rke2Active: "systemctl is-active rke2-server 2>/dev/null || systemctl is-active rke2-agent 2>/dev/null || echo inactive",
  kubeadm: 'command -v kubeadm || true',
  kubelet: 'command -v kubelet || true',
  python3: 'command -v python3 || true',
  cniConfig: "ls /etc/cni/net.d 2>/dev/null | tr '\\n' ' ' || true",
  containerdVersion: 'containerd --version 2>/dev/null || true',
  // Cloud awareness (read-only, no metadata-service calls): the DMI strings
  // identify AWS EC2 / Azure / GCP, and the local addresses show whether the
  // address KubeForge connects to is NAT'ed (public IP not on any interface).
  cloud: "cat /sys/class/dmi/id/sys_vendor /sys/class/dmi/id/product_name /sys/class/dmi/id/board_vendor /sys/class/dmi/id/chassis_asset_tag /sys/class/dmi/id/bios_version 2>/dev/null | tr '\\n' ' ' || true",
  localIps: "ip -4 -o addr show scope global 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | tr '\\n' ' ' || hostname -I 2>/dev/null || true",
  primaryIp: "ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \\([0-9.]*\\).*/\\1/p' | head -1",
};

/** AWS, Azure or GCP from DMI strings; '' for anything else (on-prem, other clouds). */
function detectCloud(dmi = ''): string {
  const text = String(dmi).toLowerCase();
  if (/amazon ec2|\bamazon\b|ec2/.test(text)) return 'aws';
  // Azure VMs report "Microsoft Corporation / Virtual Machine" and this chassis asset tag.
  if (/7783-7084-3265-9085-8269-3286-77/.test(text) || /microsoft corporation.*virtual machine/.test(text)) return 'azure';
  if (/google/.test(text)) return 'gcp';
  return '';
}

/**
 * The address other nodes should use for this VM. On AWS/Azure KubeForge often
 * connects to a public IP that is NAT'ed and not on any interface; node-to-node
 * traffic (etcd, API, CNI) must then use the private interface address.
 */
function addressFacts(connectIp: string, localIpsText = '', primaryIpText = '') {
  const localIps = String(localIpsText).split(/\s+/).filter((ip) => /^\d{1,3}(\.\d{1,3}){3}$/.test(ip));
  const primary = String(primaryIpText).trim();
  const natDetected = localIps.length > 0 && !localIps.includes(connectIp);
  const privateIp = natDetected ? (localIps.includes(primary) ? primary : localIps[0]) : connectIp;
  return { localIps, natDetected, privateIp };
}

interface DiscoveryLogEntry { time: string; host: string; command: string; output: string; stage: string }

/** Runs every discovery command over one SSH session. `onLog`, if given, fires immediately after each command for live streaming — the return value is still the authoritative record. */
async function runDiscovery(vm: any, onLog: any) {
  const credential = await getCredential(vm.credentialRef);
  if (!credential) {
    const err: AppError = new Error(`No credential registered for "${vm.credentialRef}"`);
    err.code = 'NO_CREDENTIAL';
    throw err;
  }

  const log: DiscoveryLogEntry[] = [];
  const host = `${vm.name} (${vm.ip})`;

  const data = await sshClient.withConnection(vm, credential, async (conn: any) => {
    const run = async (cmd: any) => {
      const result = await sshClient.exec(conn, cmd);
      const entry = { time: new Date().toISOString(), host, command: cmd, output: result.stdout || result.stderr || '(no output)', stage: 'discovery' };
      log.push(entry);
      if (onLog) onLog(entry);
      return result;
    };

    const os = await run(COMMANDS.os);
    const hostname = await run(COMMANDS.hostname);
    const kernel = await run(COMMANDS.kernel);
    const arch = await run(COMMANDS.arch);
    const cpu = await run(COMMANDS.cpuCores);
    const ram = await run(COMMANDS.ramMb);
    const swap = await run(COMMANDS.swapMb);
    const disk = await run(COMMANDS.diskFreeGb);
    const brnf = await run(COMMANDS.brNetfilter);
    const ovl = await run(COMMANDS.overlay);
    const bridge = await run(COMMANDS.sysctlBridge);
    const ipfwd = await run(COMMANDS.sysctlIpForward);
    const runtime = await run(COMMANDS.containerRuntime);
    const dns = await run(COMMANDS.dns);
    const leftovers = await run(COMMANDS.k8sLeftovers);
    const time = await run(COMMANDS.timeSynced);
    const rke2Service = await run(COMMANDS.rke2Service);
    const rke2Active = await run(COMMANDS.rke2Active);
    const kubeadm = await run(COMMANDS.kubeadm);
    const kubelet = await run(COMMANDS.kubelet);
    const python3 = await run(COMMANDS.python3);
    const cniConfig = await run(COMMANDS.cniConfig);
    const containerdVersion = await run(COMMANDS.containerdVersion);
    const cloud = await run(COMMANDS.cloud);
    const localIps = await run(COMMANDS.localIps);
    const primaryIp = await run(COMMANDS.primaryIp);
    const addresses = addressFacts(vm.ip, localIps.stdout || '', primaryIp.stdout || '');

    return {
      vmName: vm.name,
      ip: vm.ip,
      role: vm.role,
      os: os.stdout || 'Unknown',
      hostname: String(hostname.stdout || '').trim().split('\n').pop() || '',
      kernel: kernel.stdout,
      arch: arch.stdout,
      cpuCores: parseInt(cpu.stdout, 10) || 0,
      ramGb: Math.round((parseInt(ram.stdout, 10) || 0) / 1024),
      diskFreeGb: parseInt(disk.stdout, 10) || 0,
      swapEnabled: (parseInt(swap.stdout, 10) || 0) > 0,
      kernelModules: {
        br_netfilter: (parseInt(brnf.stdout, 10) || 0) > 0,
        overlay: (parseInt(ovl.stdout, 10) || 0) > 0,
      },
      sysctl: {
        'net.bridge.bridge-nf-call-iptables': parseInt(bridge.stdout, 10) || 0,
        'net.ipv4.ip_forward': parseInt(ipfwd.stdout, 10) || 0,
      },
      containerRuntimeActive: runtime.stdout.trim() === 'active',
      dnsResolves: dns.stdout.trim() === 'ok',
      existingK8sLeftovers: leftovers.stdout.trim() === 'yes',
      timeSynced: time.stdout.trim().toLowerCase() === 'yes',
      // Distribution facts are stored as plain JSON so the AI, preflight and
      // validation engines all reason about the same snapshot of the host.
      rke2ServicePresent: /rke2-(server|agent)\.service/i.test(rke2Service.stdout || ''),
      rke2ServiceActive: (rke2Active.stdout || '').trim().toLowerCase() === 'active',
      kubeadmAvailable: Boolean((kubeadm.stdout || '').trim()),
      kubeletAvailable: Boolean((kubelet.stdout || '').trim()),
      python3Available: Boolean((python3.stdout || '').trim()),
      cniConfigFiles: (cniConfig.stdout || '').trim(),
      containerdVersion: (containerdVersion.stdout || '').trim(),
      ansibleUser: vm.username || null,
      cloudProvider: detectCloud(cloud.stdout || ''),
      localIps: addresses.localIps,
      natDetected: addresses.natDetected,
      privateIp: addresses.privateIp,
      connection: 'Connected',
      checkedAt: new Date().toISOString(),
    };
  });

  return { data, log };
}

async function runDiscoveryForProject(project: any, onLog: any) {
  const results: Record<string, unknown> = {};
  const combinedLog: DiscoveryLogEntry[] = [];

  for (const vm of project.vms) {
    const host = `${vm.name} (${vm.ip})`;
    try {
      // eslint-disable-next-line no-await-in-loop
      const { data, log } = await runDiscovery(vm, onLog);
      results[vm.name] = data;
      const doneEntry = { time: new Date().toISOString(), host, command: '[DISCOVERY]', output: 'Host discovery completed successfully', stage: 'discovery' };
      combinedLog.push(...log, doneEntry);
      if (onLog) onLog(doneEntry);
    } catch (err) {
      results[vm.name] = {
        vmName: vm.name, ip: vm.ip, role: vm.role, connection: 'Failed', error: err.message, checkedAt: new Date().toISOString(),
      };
      const failEntry = { time: new Date().toISOString(), host, command: '[DISCOVERY]', output: `Failed: ${err.message}`, stage: 'discovery' };
      combinedLog.push(failEntry);
      if (onLog) onLog(failEntry);
    }
  }

  return { results, log: combinedLog };
}

export default { runDiscovery, runDiscoveryForProject, detectCloud, addressFacts };

export { detectCloud };
export { addressFacts };

export { runDiscovery };
export { runDiscoveryForProject };
