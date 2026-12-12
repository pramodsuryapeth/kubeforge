import sshClient from './sshClient.ts';
import mod_36 from './cryptoVault.ts';
import mod_37 from './requirementEngine.ts';
import mod_38 from '../install/winrm.ts';
const { getCredential } = mod_36;
const { CHECKS } = mod_37;
const { withWinVm } = mod_38;

/**
 * Extra read-only commands run for high-signal preflight failures. The first
 * command is always the check's registered evidenceCommand; these add the
 * context a human would collect before choosing a fix.
 */
const EXTRA_EVIDENCE_COMMANDS: Record<string, string[]> = {
  'swap-enabled': ['swapon --show'],
  'missing-br-netfilter': ["lsmod | grep -E 'br_netfilter|Module'"],
  'missing-overlay-module': ["lsmod | grep -E 'overlay|Module'"],
  'sysctl-bridge-nf-call-iptables': ['sysctl -a 2>/dev/null | grep bridge-nf-call-iptables || true'],
  'sysctl-ip-forward': ['sysctl -a 2>/dev/null | grep ip_forward || true'],
  'dns-resolution-failure': ['getent hosts kubernetes.io || true', 'cat /etc/resolv.conf'],
  'existing-k8s-leftovers': ['ls -ld /etc/kubernetes /var/lib/etcd 2>&1 || true'],
  'time-sync-drift': ['timedatectl status', 'chronyc tracking 2>/dev/null || true'],
};

const MAX_OUTPUT = 4000;
// Keep the head (command banner, first error) and, above all, the tail:
// journalctl, kubectl logs and install scripts print the newest lines last.
const HEAD_OUTPUT = 1000;
const clip = (value: any) => {
  const text = String(value === undefined || value === null ? '' : value);
  if (text.length <= MAX_OUTPUT) return text;
  const marker = '\n...[output trimmed]...\n';
  return text.slice(0, HEAD_OUTPUT) + marker + text.slice(-(MAX_OUTPUT - HEAD_OUTPUT - marker.length));
};
const makeItem = (command: any, stdout: any, stderr: any, code: any) => ({
  command: String(command || ''),
  stdout: clip(stdout),
  stderr: clip(stderr),
  exit_code: Number.isFinite(Number(code)) ? Number(code) : 1,
});

/**
 * Runs the investigation playbook's read-only commands on the affected host.
 * The same EvidenceItem shape is used for SSH and WinRM so KubeForge AI cannot
 * tell (and does not need to know) which transport collected the evidence.
 */
async function collectDynamicEvidence({ project, vmName, os = 'linux', commands = [] }: any) {
  const unique = [...new Set((commands || []).filter(Boolean))].slice(0, 8);
  if (unique.length === 0) return [];
  const vm = (project.vms || []).find((v: any) => v.name === vmName);
  if (!vm) return [makeItem(unique[0], '', `VM "${vmName}" not found on this project`, 1)];

  if (vm.os === 'windows' || os === 'windows') {
    try {
      return await withWinVm(vm, async (r: any) => {
        const items = [];
        for (const command of unique) {
          // eslint-disable-next-line no-await-in-loop
          const result = await r.ps(command);
          items.push(makeItem(command, result.stdout, '', result.code));
        }
        return items;
      });
    } catch (err) {
      return [makeItem(unique[0], '', err.message, 1)];
    }
  }

  try {
    const credential = await getCredential(vm.credentialRef);
    if (!credential) return [makeItem(unique[0], '', `No credential registered for "${vm.credentialRef}"`, 1)];
    return await sshClient.withConnection(vm, credential, async (conn: any) => {
      const items = [];
      for (const command of unique) {
        // eslint-disable-next-line no-await-in-loop
        const result = await sshClient.exec(conn, command);
        items.push(makeItem(command, result.stdout, result.stderr, result.code));
      }
      return items;
    });
  } catch (err) {
    return [makeItem(unique[0], '', err.message, 1)];
  }
}

/**
 * Gathers fresh evidence for one issue over a single SSH connection and
 * returns the EvidenceItem[] shape the AI service expects — exactly the same
 * command/stdout/stderr/exit_code structure a human would collect by hand.
 */
async function collectEvidence(issue: any, project: any) {
  const vm = (project.vms || []).find((v: any) => v.name === issue.vmName);
  const check = CHECKS.find((c) => c.key === issue.key);
  const commands = [check ? check.evidenceCommand : 'echo "no diagnostic command registered for this check"'];
  for (const command of [
    ...(EXTRA_EVIDENCE_COMMANDS[issue.key] || []),
    ...((project.desiredState && project.desiredState.evidenceCommands) || []),
  ]) {
    if (command && !commands.includes(command)) commands.push(command);
  }

  if (!vm) {
    return [makeItem(commands[0], '', `VM "${issue.vmName}" not found on this project`, 1)];
  }

  try {
    const credential = await getCredential(vm.credentialRef);
    if (!credential) {
      return [makeItem(commands[0], '', `No credential registered for "${vm.credentialRef}"`, 1)];
    }
    return await sshClient.withConnection(vm, credential, async (conn: any) => {
      const items = [];
      for (const command of commands) {
        // eslint-disable-next-line no-await-in-loop
        const result = await sshClient.exec(conn, command);
        items.push(makeItem(command, result.stdout, result.stderr, result.code));
      }
      return items;
    });
  } catch (err) {
    return [makeItem(commands[0], '', err.message, 1)];
  }
}

export default { collectEvidence, collectDynamicEvidence, EXTRA_EVIDENCE_COMMANDS };

export { collectEvidence };
export { collectDynamicEvidence };
export { EXTRA_EVIDENCE_COMMANDS };
