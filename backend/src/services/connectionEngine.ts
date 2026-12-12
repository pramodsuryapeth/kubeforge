import sshClient from './sshClient.ts';
import winrm from '../install/winrm.ts';
import mod_34 from './cryptoVault.ts';
const { getCredential } = mod_34;

/**
 * Plain-language next step for a failed connection. Cloud VMs (AWS, Azure) fail
 * mostly on the security group / NSG, the login user, or WinRM not being enabled.
 */
function connectionHint(message: string, vm: any): string {
  const m = String(message || '').toLowerCase();
  const windows = vm.os === 'windows';
  const port = vm.port || (windows ? 5986 : 22);
  if (/etimedout|timed out|timeout|ehostunreach|enetunreach/.test(m)) {
    return `Port ${port} did not answer. On AWS allow TCP ${port} from the KubeForge server in the instance's security group (and the subnet's network ACL); on Azure add an inbound NSG rule for TCP ${port}. Use the public IP when KubeForge is outside the VPC/VNet.`;
  }
  if (/econnrefused/.test(m)) {
    return windows
      ? `The VM is reachable but nothing listens on ${port}. Enable the WinRM HTTPS listener (AWS: user data or SSM Run Command; Azure: Run Command) — see Docs › Cloud VMs.`
      : `The VM is reachable but SSH is not listening on ${port}. Check that sshd is running and the port is correct.`;
  }
  if (/all configured authentication methods failed|authentication failed|permission denied|401|access is denied|unauthorized/.test(m)) {
    return windows
      ? 'WinRM rejected the login. AWS: use Administrator with the password decrypted from the key pair. Azure: use the admin user set when the VM was created.'
      : 'SSH rejected the login. AWS uses key-pair login with ubuntu (Ubuntu), ec2-user (Amazon Linux/RHEL) or admin (Debian); Azure uses the admin user you chose, often azureuser. Store the .pem key in Vault as an SSH key.';
  }
  if (/self[- ]signed|certificate|unable to verify|cert/.test(m)) {
    return 'The WinRM HTTPS certificate is not trusted. Pin its SHA-256 fingerprint on the host, or turn off TLS verification for this lab host only.';
  }
  return '';
}

/** Opens a real session to confirm reachability + auth: SSH on Linux, WinRM/PowerShell on Windows. */
async function checkConnection(vm: any, onLog: any) {
  const checkedAt = new Date().toISOString();
  const host = `${vm.name} (${vm.ip})`;
  const credential = await getCredential(vm.credentialRef);
  const command = vm.os === 'windows' ? 'WinRM connection test' : 'SSH connection test';

  if (!credential) {
    const entry = { vmName: vm.name, ip: vm.ip, result: 'Failed', reason: `No credential registered for "${vm.credentialRef}" — add it on the Vault page`, checkedAt };
    if (onLog) onLog({ time: checkedAt, host, command, output: `[ERROR] ${entry.reason}`, stage: 'connection' });
    return entry;
  }

  let sudoWarning = '';
  try {
    if (vm.os === 'windows') {
      // makeWinRemote validates the credential type and builds the WinRM connection; ps() proves the host answers.
      await winrm.withWinVm(vm, (r: any) => r.ps('"ok"'));
    } else {
      const conn = await sshClient.connect(vm, credential);
      // Setup needs passwordless sudo; a login that works but prompts for a
      // sudo password passes this check and then fails at the first install step.
      try {
        const sudo = await sshClient.exec(conn, '[ "$(id -u)" = 0 ] || sudo -n true');
        if (sudo.code !== 0) sudoWarning = `Connected, but passwordless sudo is not available for ${vm.username || 'this user'}. Run: echo '<user> ALL=(ALL) NOPASSWD:ALL' | sudo tee /etc/sudoers.d/kubeforge`;
      } catch { /* the check itself is best-effort */ }
      const fingerprint = (conn as { kubeforgeHostKey?: string }).kubeforgeHostKey || '';
      // Trust on first use: pin the presented SHA-256 host key on the VM record.
      // Callers that persist `project` keep it; a mismatch would have blocked above.
      if (fingerprint && !vm.sshHostKeyFingerprint) {
        vm.sshHostKeyFingerprint = fingerprint;
        vm.sshHostKeyTrustedAt = new Date().toISOString();
      }
      conn.end();
    }
    if (onLog) onLog({ time: checkedAt, host, command, output: sudoWarning ? `[WARN] ${sudoWarning}` : '[OK] Connected', stage: 'connection' });
    return { vmName: vm.name, ip: vm.ip, result: 'Connected', authType: credential.authType, checkedAt, ...(sudoWarning ? { warning: sudoWarning, sudoOk: false } : {}), ...(vm.sshHostKeyFingerprint ? { sshHostKeyFingerprint: vm.sshHostKeyFingerprint } : {}) };
  } catch (err) {
    const hint = connectionHint(err.message, vm);
    if (onLog) onLog({ time: checkedAt, host, command, output: `[ERROR] ${err.message}${hint ? `\n[HINT] ${hint}` : ''}`, stage: 'connection' });
    return { vmName: vm.name, ip: vm.ip, result: 'Failed', reason: err.message, ...(hint ? { hint } : {}), checkedAt };
  }
}

/**
 * Checks every host, or only the named hosts (from the three-dot menu / ticked-host action).
 * Unknown names are ignored so a stale selection never aborts the whole check. Hosts are checked
 * with bounded parallelism; a slow/unreachable machine no longer blocks every other host.
 */
async function checkConnectionForProject(project: any, onLog: any, names: string[] | null = null) {
  const requested = Array.isArray(names) ? names : null;
  const vms = requested && requested.length
    ? (project.vms || []).filter((vm: any) => requested.includes(vm.name))
    : (project.vms || []);
  const results: Record<string, Awaited<ReturnType<typeof checkConnection>>> = {};
  const limit = Number(process.env.KF_CONNECTION_PARALLEL || 6);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, vms.length) }, async () => {
    while (next < vms.length) {
      const vm = vms[next];
      next += 1;
      // eslint-disable-next-line no-await-in-loop
      results[vm.name] = await checkConnection(vm, onLog);
    }
  }));
  return results;
}

export default { checkConnection, checkConnectionForProject, connectionHint };

export { connectionHint };

export { checkConnection };
export { checkConnectionForProject };
