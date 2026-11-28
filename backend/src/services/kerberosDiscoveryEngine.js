/**
 * Read-only inspection for Kerberos projects.
 *
 * The Kubernetes discovery engine speaks Linux shell only; a Kerberos domain
 * controller is Windows and must be inspected over WinRM instead. This runs
 * equivalent, non-mutating checks on whichever OS each host uses so the
 * "Discover" step can gate the Kerberos setup in the same way.
 */
const sshClient = require('./sshClient');
const { getCredential } = require('./cryptoVault');
const { withWinVm } = require('../install/winrm');

const LINUX_COMMANDS = {
  hostname: 'hostname',
  os: ". /etc/os-release 2>/dev/null && printf '%s' \"$PRETTY_NAME\" || uname -s",
  kernel: 'uname -r',
  cpuCores: 'nproc',
  ramMb: "free -m | awk '/Mem:/ {print $2}'",
  diskFreeGb: "df -BG --output=avail / | tail -1 | tr -dc '0-9'",
  timeSynced: 'timedatectl show --property=NTPSynchronized --value 2>/dev/null || echo unknown',
};

const WINDOWS_COMMANDS = {
  hostname: '$env:COMPUTERNAME',
  os: "try { (Get-CimInstance Win32_OperatingSystem).Caption } catch { 'Unknown' }",
  version: "try { (Get-CimInstance Win32_OperatingSystem).Version } catch { '' }",
  domain: "try { (Get-CimInstance Win32_ComputerSystem).Domain } catch { '' }",
  adRole: "try { $f=Get-WindowsFeature -Name AD-Domain-Services -ErrorAction SilentlyContinue; if($f){$f.InstallState}else{'Unknown'} } catch { 'Unknown' }",
  ip: "try { (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object {$_.IPAddress -ne '127.0.0.1'} | Select-Object -First 1 -ExpandProperty IPAddress) } catch { '' }",
  timeSynced: '[DateTime]::Now.ToString("o")',
};

function entry(host, command, output, stage = 'discovery') {
  return { time: new Date().toISOString(), host, command, output, stage };
}

async function discoverLinux(vm, onLog) {
  const credential = await getCredential(vm.credentialRef);
  if (!credential) throw new Error(`No credential registered for "${vm.credentialRef}"`);
  const host = `${vm.name} (${vm.ip})`;

  return sshClient.withConnection(vm, credential, async (conn) => {
    const run = async (cmd) => {
      const result = await sshClient.exec(conn, cmd);
      const log = entry(host, cmd, result.stdout || result.stderr || '(no output)');
      if (onLog) onLog(log);
      return result;
    };

    const out = {};
    for (const [key, cmd] of Object.entries(LINUX_COMMANDS)) {
      // eslint-disable-next-line no-await-in-loop
      out[key] = await run(cmd);
    }
    return {
      vmName: vm.name, ip: vm.ip, role: vm.role, os: 'Linux',
      osLabel: out.os.stdout.trim() || 'Unknown',
      hostname: out.hostname.stdout.trim(),
      kernel: out.kernel.stdout.trim(),
      cpuCores: parseInt(out.cpuCores.stdout, 10) || 0,
      ramGb: Math.round((parseInt(out.ramMb.stdout, 10) || 0) / 1024),
      diskFreeGb: parseInt(out.diskFreeGb.stdout, 10) || 0,
      timeSynced: out.timeSynced.stdout.trim() !== 'no',
      connection: 'Connected',
      checkedAt: new Date().toISOString(),
    };
  });
}

async function discoverWindows(vm, onLog) {
  const host = `${vm.name} (${vm.ip})`;
  return withWinVm(vm, async (r) => {
    const run = async (cmd) => {
      const result = await r.ps(cmd);
      const log = entry(host, cmd, result.stdout.trim() || '(no output)');
      if (onLog) onLog(log);
      return result;
    };

    const out = {};
    for (const [key, cmd] of Object.entries(WINDOWS_COMMANDS)) {
      // eslint-disable-next-line no-await-in-loop
      out[key] = await run(cmd);
    }
    return {
      vmName: vm.name, ip: vm.ip, role: vm.role, os: 'Windows',
      osLabel: out.os.stdout.trim() || 'Unknown',
      hostname: out.hostname.stdout.trim(),
      version: out.version.stdout.trim(),
      domain: out.domain.stdout.trim(),
      adRole: out.adRole.stdout.trim(),
      detectedIp: out.ip.stdout.trim(),
      time: out.timeSynced.stdout.trim(),
      connection: 'Connected',
      checkedAt: new Date().toISOString(),
    };
  });
}

/** Inspects every Kerberos host and streams each command as it runs. */
async function runKerberosDiscoveryForProject(project, onLog) {
  const results = {};
  const log = [];

  for (const vm of project.vms || []) {
    const host = `${vm.name} (${vm.ip})`;
    try {
      // eslint-disable-next-line no-await-in-loop
      const data = vm.os === 'windows'
        ? await discoverWindows(vm, onLog)
        : await discoverLinux(vm, onLog);
      results[vm.name] = data;
      const done = entry(host, '[DISCOVERY]', `${vm.name} inspected successfully (${data.osLabel})`);
      log.push(done);
      if (onLog) onLog(done);
    } catch (err) {
      results[vm.name] = {
        vmName: vm.name, ip: vm.ip, role: vm.role, os: vm.os || 'linux',
        connection: 'Failed', error: err.message, checkedAt: new Date().toISOString(),
      };
      const failed = entry(host, '[DISCOVERY]', `Failed: ${err.message}`);
      log.push(failed);
      if (onLog) onLog(failed);
    }
  }

  return { results, log };
}

module.exports = { runKerberosDiscoveryForProject };
