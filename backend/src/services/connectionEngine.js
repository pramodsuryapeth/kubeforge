const sshClient = require('./sshClient');
const winrm = require('../install/winrm');
const { getCredential } = require('./cryptoVault');

/** Opens a real session to confirm reachability + auth: SSH on Linux, WinRM/PowerShell on Windows. */
async function checkConnection(vm, onLog) {
  const checkedAt = new Date().toISOString();
  const host = `${vm.name} (${vm.ip})`;
  const credential = await getCredential(vm.credentialRef);
  const command = vm.os === 'windows' ? 'WinRM connection test' : 'SSH connection test';

  if (!credential) {
    const entry = { vmName: vm.name, ip: vm.ip, result: 'Failed', reason: `No credential registered for "${vm.credentialRef}" — add it on the Vault page`, checkedAt };
    if (onLog) onLog({ time: checkedAt, host, command, output: `[ERROR] ${entry.reason}`, stage: 'connection' });
    return entry;
  }

  try {
    if (vm.os === 'windows') {
      // makeWinRemote validates the credential type and builds the WinRM connection; ps() proves the host answers.
      await winrm.withWinVm(vm, (r) => r.ps('"ok"'));
    } else {
      const conn = await sshClient.connect(vm, credential);
      conn.end();
    }
    if (onLog) onLog({ time: checkedAt, host, command, output: '[OK] Connected', stage: 'connection' });
    return { vmName: vm.name, ip: vm.ip, result: 'Connected', authType: credential.authType, checkedAt };
  } catch (err) {
    if (onLog) onLog({ time: checkedAt, host, command, output: `[ERROR] ${err.message}`, stage: 'connection' });
    return { vmName: vm.name, ip: vm.ip, result: 'Failed', reason: err.message, checkedAt };
  }
}

/**
 * Checks every host, or only the named hosts (from the three-dot menu / ticked-host action).
 * Unknown names are ignored so a stale selection never aborts the whole check. Hosts are checked
 * with bounded parallelism; a slow/unreachable machine no longer blocks every other host.
 */
async function checkConnectionForProject(project, onLog, names = null) {
  const requested = Array.isArray(names) ? names : null;
  const vms = requested && requested.length
    ? (project.vms || []).filter((vm) => requested.includes(vm.name))
    : (project.vms || []);
  const results = {};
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

module.exports = { checkConnection, checkConnectionForProject };
