import sshClient from './sshClient.ts';
import mod_39 from './cryptoVault.ts';
import mod_40 from '../install/winrm.ts';
const { getCredential } = mod_39;
const { withWinVm } = mod_40;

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

interface CommandResult {
  stdout: string;
  stderr?: string;
  code?: number;
}

interface DiscoveryEntry {
  time: string;
  host: string;
  command: string;
  output: string;
  stage: string;
}

interface DiscoveryResult {
  vmName: string;
  ip: string;
  role: string;
  os: string;
  osLabel: string;
  connection: string;
  checkedAt: string;
  error?: string;
  [key: string]: unknown;
}

function entry(host: any, command: any, output: any, stage = 'discovery'): DiscoveryEntry {
  return { time: new Date().toISOString(), host, command, output, stage };
}

async function discoverLinux(vm: any, onLog: any): Promise<DiscoveryResult> {
  const credential = await getCredential(vm.credentialRef);
  if (!credential) throw new Error(`No credential registered for "${vm.credentialRef}"`);
  const host = `${vm.name} (${vm.ip})`;

  return sshClient.withConnection(vm, credential, async (conn: any) => {
    const run = async (cmd: string): Promise<CommandResult> => {
      const result = await sshClient.exec(conn, cmd);
      const log = entry(host, cmd, result.stdout || result.stderr || '(no output)');
      if (onLog) onLog(log);
      return result;
    };

    const out: Record<string, CommandResult> = {};
    for (const [key, cmd] of Object.entries(LINUX_COMMANDS)) {
      // eslint-disable-next-line no-await-in-loop
      out[key] = await run(cmd);
    }
    return {
      vmName: vm.name, ip: vm.ip, role: vm.role, os: 'Linux',
      osLabel: (out.os?.stdout ?? '').trim() || 'Unknown',
      hostname: (out.hostname?.stdout ?? '').trim(),
      kernel: (out.kernel?.stdout ?? '').trim(),
      cpuCores: parseInt(out.cpuCores?.stdout ?? '', 10) || 0,
      ramGb: Math.round((parseInt(out.ramMb?.stdout ?? '', 10) || 0) / 1024),
      diskFreeGb: parseInt(out.diskFreeGb?.stdout ?? '', 10) || 0,
      timeSynced: (out.timeSynced?.stdout ?? '').trim() !== 'no',
      connection: 'Connected',
      checkedAt: new Date().toISOString(),
    };
  });
}

async function discoverWindows(vm: any, onLog: any): Promise<DiscoveryResult> {
  const host = `${vm.name} (${vm.ip})`;
  return withWinVm(vm, async (r: any) => {
    const run = async (cmd: string): Promise<CommandResult> => {
      const result = await r.ps(cmd);
      const log = entry(host, cmd, result.stdout.trim() || '(no output)');
      if (onLog) onLog(log);
      return result;
    };

    const out: Record<string, CommandResult> = {};
    for (const [key, cmd] of Object.entries(WINDOWS_COMMANDS)) {
      // eslint-disable-next-line no-await-in-loop
      out[key] = await run(cmd);
    }
    return {
      vmName: vm.name, ip: vm.ip, role: vm.role, os: 'Windows',
      osLabel: (out.os?.stdout ?? '').trim() || 'Unknown',
      hostname: (out.hostname?.stdout ?? '').trim(),
      version: (out.version?.stdout ?? '').trim(),
      domain: (out.domain?.stdout ?? '').trim(),
      adRole: (out.adRole?.stdout ?? '').trim(),
      detectedIp: (out.ip?.stdout ?? '').trim(),
      time: (out.timeSynced?.stdout ?? '').trim(),
      connection: 'Connected',
      checkedAt: new Date().toISOString(),
    };
  });
}

/** Inspects every Kerberos host and streams each command as it runs. */
async function runKerberosDiscoveryForProject(project: any, onLog: any) {
  const results: Record<string, DiscoveryResult> = {};
  const log: DiscoveryEntry[] = [];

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
        vmName: vm.name, ip: vm.ip, role: vm.role, os: vm.os || 'linux', osLabel: 'Unknown',
        connection: 'Failed', error: err.message, checkedAt: new Date().toISOString(),
      };
      const failed = entry(host, '[DISCOVERY]', `Failed: ${err.message}`);
      log.push(failed);
      if (onLog) onLog(failed);
    }
  }

  return { results, log };
}

export default { runKerberosDiscoveryForProject };

export { runKerberosDiscoveryForProject };
