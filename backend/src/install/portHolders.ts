/**
 * Read-only inspection and user-authorized termination of the process holding a
 * configured port.
 *
 * This module never decides to kill anything on its own. The installer only
 * calls stop() after the user has explicitly chosen "keep this port" for a
 * port-conflict prompt, and the backend re-inspects the port immediately before
 * each kill so a PID cannot be reused between prompt and action.
 */

const LINUX_PROTECTED_NAME = /^(systemd|init|kthreadd|kworker|ksoftirqd|sshd|kf-run|kubeforge|sudo)$/i;
const WINDOWS_PROTECTED_NAME = /^(system|system idle process|svchost|lsass|services|wininit|winlogon|smss|csrss|winrm|wsmprovhost|powershell|pwsh|cmd|kf-run|kubeforge)$/i;
const PROTECTED_COMMAND = /kubeforge|kf-run|sshd|winrm|wsmprovhost/i;

function protectedReason(os: any, holder: any) {
  const pid = Number(holder?.pid);
  const name = String(holder?.name || '').replace(/\.exe$/i, '');
  const command = String(holder?.command || '');
  if (!Number.isInteger(pid) || pid <= 5) return 'Protected low/system PID';
  if ((os === 'windows' ? WINDOWS_PROTECTED_NAME : LINUX_PROTECTED_NAME).test(name)) return `Protected system process (${name})`;
  if (PROTECTED_COMMAND.test(command)) return 'Protected KubeForge/remote-access process';
  return null;
}

function isProtected(os: any, holder: any) { return Boolean(protectedReason(os, holder)); }

/** Commands shown to the user before they confirm. Only the PID from a fresh inspection is used. */
function commandsFor(os: any, holder: any) {
  const pid = Number(holder?.pid);
  if (!Number.isInteger(pid) || pid <= 0) return [];
  if (os === 'windows') return [`Stop-Process -Id ${pid} -Force`];
  return [
    `kill -TERM ${pid}`,
    `kill -KILL ${pid} (only if still alive after a short wait)`,
  ];
}

interface PortHolder {
  port: number;
  pid: number;
  name: string;
  command: string;
  user: string;
  os: any;
  [key: string]: unknown;
}

function normalize(os: any, rows: any) {
  const seen = new Set<string>();
  return (Array.isArray(rows) ? rows : []).map((r): PortHolder | null => {
    const holder: PortHolder = {
      port: Number(r?.port),
      pid: Number(r?.pid),
      name: String(r?.name || ''),
      command: String(r?.command || ''),
      user: String(r?.user || ''),
      os,
    };
    if (!Number.isInteger(holder.port) || !Number.isInteger(holder.pid) || holder.pid <= 0) return null;
    return holder;
  }).filter((h): h is PortHolder => h !== null).filter((h) => {
    const key = `${h.port}:${h.pid}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map((h) => {
    const reason = protectedReason(os, h);
    return {
      ...h,
      protected: Boolean(reason),
      protectedReason: reason,
      commands: reason ? [] : commandsFor(os, h),
    };
  });
}

/** Linux: ss/lsof identify listening PIDs; /proc and ps provide readable details. */
function linuxInspectScript(ports: any) {
  return `python3 - <<'PY'
import json, re, subprocess
ports = ${JSON.stringify([...new Set(ports.map(Number).filter((p: any) => Number.isInteger(p) && p > 0 && p <= 65535))])}
out = []
for port in ports:
    pids = set()
    try:
        ss = subprocess.run(['ss', '-ltnpH', '( sport = :%d )' % port], capture_output=True, text=True, timeout=5).stdout
        pids.update(int(x) for x in re.findall(r'pid=(\\d+)', ss))
    except Exception:
        pass
    try:
        lsof = subprocess.run(['lsof', '-nP', '-iTCP:%d' % port, '-sTCP:LISTEN', '-F', 'pn'], capture_output=True, text=True, timeout=5).stdout
        pids.update(int(line[1:]) for line in lsof.splitlines() if line.startswith('p') and line[1:].isdigit())
    except Exception:
        pass
    for pid in sorted(pids):
        name, command, user = '', '', ''
        try:
            name = open('/proc/%d/comm' % pid).read().strip()
        except Exception:
            pass
        try:
            command = open('/proc/%d/cmdline' % pid, 'rb').read().replace(b'\\x00', b' ').decode('utf-8', 'replace').strip()
        except Exception:
            pass
        try:
            user = subprocess.run(['ps', '-o', 'user=', '-p', str(pid)], capture_output=True, text=True, timeout=2).stdout.strip()
        except Exception:
            pass
        out.append({'port': port, 'pid': pid, 'name': name, 'command': command, 'user': user})
print(json.dumps(out))
PY`;
}

/** Windows: Get-NetTCPConnection owns the port; Win32_Process supplies name/command. */
function windowsInspectScript(ports: any) {
  const list = [...new Set(ports.map(Number).filter((p: any) => Number.isInteger(p) && p > 0 && p <= 65535))].join(',');
  return `$ports=@(${list})
$out=@()
foreach($p in $ports){
  $conns=@(Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue)
  foreach($c in $conns){
    $ownerPid=[int]$c.OwningProcess
    $proc=Get-CimInstance Win32_Process -Filter "ProcessId=$ownerPid" -ErrorAction SilentlyContinue
    $owner=''
    if($proc){ try { $owner=(Invoke-CimMethod -InputObject $proc -MethodName GetOwner -ErrorAction SilentlyContinue).User } catch { } }
    $out += [ordered]@{
      port=$p
      pid=$ownerPid
      name=$(if($proc){ [string]$proc.Name } else { '' })
      command=$(if($proc){ [string]$proc.CommandLine } else { '' })
      user=$owner
    }
  }
}
$out | ConvertTo-Json -Compress -Depth 4`;
}

/** Returns every process currently listening on the given ports. Read-only. */
async function inspect(driver: any, r: any, vm: any, ports: any) {
  const os = vm.os || 'linux';
  const command = os === 'windows' ? windowsInspectScript(ports) : linuxInspectScript(ports);
  const x = os === 'windows' ? await r.ps(command) : await r.sh(command);
  if (x.code !== 0) throw new Error(`Could not inspect the process using the configured port: ${(x.stderr || x.stdout || '').slice(0, 500)}`);
  let rows;
  try { rows = JSON.parse(String(x.stdout || '').replace(/^\uFEFF/, '').trim() || '[]'); }
  catch { throw new Error(`Could not read port owner details from ${vm.name}: ${String(x.stdout || '').slice(0, 300)}`); }
  return normalize(os, rows);
}

/**
 * Stops only the exact PIDs the backend just re-inspected. Every command is
 * returned so the install detail can show what KubeForge AI actually ran.
 */
async function stop(driver: any, r: any, vm: any, holders: any, emit?: any) {
  const os = vm.os || 'linux';
  const results = [];
  for (const holder of holders) {
    if (isProtected(os, holder)) {
      results.push({ ...holder, success: false, error: protectedReason(os, holder), commands: [] });
      continue;
    }
    const pid = Number(holder.pid);
    const commands = [];
    if (os === 'windows') {
      const cmd = `Stop-Process -Id ${pid} -Force`;
      const x = await r.ps(cmd);
      commands.push({ command: cmd, exitCode: x.code, success: x.code === 0, stdout: String(x.stdout || '').slice(0, 1000) });
    } else {
      const term = `kill -TERM ${pid} 2>/dev/null || true`;
      const x = await r.sh(term);
      commands.push({ command: term, exitCode: x.code, success: x.code === 0, stdout: String(x.stdout || '').slice(0, 1000) });

      const wait = `for i in 1 2 3 4; do kill -0 ${pid} 2>/dev/null || exit 0; sleep 0.5; done`;
      await r.sh(wait);
      commands.push({ command: wait, exitCode: null, success: true, stdout: '' });

      const check = `kill -0 ${pid} 2>/dev/null`;
      const alive = await r.sh(check);
      commands.push({ command: check, exitCode: alive.code, success: true, stdout: '' });
      if (alive.code === 0) {
        const kill = `kill -KILL ${pid} 2>/dev/null || true`;
        const killed = await r.sh(kill);
        commands.push({ command: kill, exitCode: killed.code, success: killed.code === 0, stdout: String(killed.stdout || '').slice(0, 1000) });
      }
    }
    const success = commands.every((c) => c.success);
    emit?.({ type: 'log', line: `[port] user authorized stop of PID ${pid} (${holder.name || 'unknown'}) on port ${holder.port}` });
    for (const c of commands) emit?.({ type: 'log', line: `[port] ${c.success ? 'ok' : 'FAILED'} (exit ${c.exitCode ?? '—'}): ${c.command}` });
    results.push({ ...holder, commands, success });
  }
  return results;
}

export default { inspect, stop, commandsFor, isProtected, protectedReason, normalize };

export { inspect };
export { stop };
export { commandsFor };
export { isProtected };
export { protectedReason };
export { normalize };
