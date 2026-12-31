/**
 * Preflight: runs scripts/linux/Preflight.sh (or scripts/windows/Preflight.ps1
 * on Windows VMs) on the VM before the real install script, and turns its findings into one decision.
 *
 * The install scripts used to discover a busy port or a broken apt source half
 * way through, after packages were already installed. Re-running with a new
 * port then stopped as "already installed" and the port was never applied.
 * Checking first means:
 *   - busy port          -> ask the user for a new port (nothing installed yet)
 *   - not enough disk    -> ask the user to free space or pick another path
 *   - foreign software   -> stop, like the script's own "already installed"
 *   - broken apt/dpkg    -> hand to KubeForge AI as a host failure to repair
 * The check itself is read-only.
 */
import fs from 'fs';
import path from 'path';
import catalog from './catalog.ts';
import mod_q from '../services/shellQuote.ts';

const { shellSingleQuote } = mod_q;
const MB = 1024 * 1024;
const HEADROOM = 1.2; // the scripts require the estimate + 20%

export interface PortCheck { port: number; fieldKey: string; label: string; ownUnit: string; ownPath?: string; ownHttpSys?: boolean }
export interface StorageCheck { path: string; bytes: number }
export interface PreflightPlan { software: string; os?: string; ports: PortCheck[]; storage: StorageCheck[] }

const WROOT = (id: string) => `C:\\ProgramData\\KubeForge\\${id}`;
const NGINX_WIN_RUNTIME = `${WROOT('nginx')}\\runtime`;
/** Windows waits less for a busy Windows Installer: one WinRM call is capped at 60 s. */
const WIN_WAIT_SECONDS = 40;

const reEscape = (s: string) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const int = (v: any) => (Number.isInteger(Number(v)) ? Number(v) : NaN);

/**
 * Windows: ports with the service/path that may own them on a re-run, and the
 * drive each install path lives on.
 */
function planWindows(id: string, values: any = {}): PreflightPlan {
  const v = values || {};
  const ports: PortCheck[] = [];
  const add = (port: any, fieldKey: string, label: string, own: Partial<PortCheck> = {}) => {
    const p = int(port);
    if (Number.isInteger(p) && p > 0 && p <= 65535 && !ports.some((x) => x.port === p)) ports.push({ port: p, fieldKey, label, ownUnit: '', ...own });
  };
  for (const f of catalog.portFields(id, 'windows', v)) {
    const m = /^([A-Za-z_][\w-]*)\[(\d+)\]\./.exec(f.key);
    const row = m ? (v[m[1] as string] || [])[Number(m[2])] || {} : {};
    const name = reEscape(String(row.name || 'main'));
    switch (id) {
      case 'tomcat':
        add(f.value, f.key, f.label, { ownUnit: `Tomcat-${name}` });
        add(int(f.value) + 1, f.key, `${f.label} (shutdown port ${int(f.value) + 1})`, { ownUnit: `Tomcat-${name}` });
        break;
      case 'postgresql': add(f.value, f.key, f.label, { ownUnit: 'postgresql.*' }); break;
      case 'nginx': add(f.value, f.key, f.label, { ownPath: `${NGINX_WIN_RUNTIME}\\` }); break;
      case 'iis': add(f.value, f.key, f.label, { ownUnit: 'W3SVC', ownHttpSys: true }); break;
      case 'windows-exporter': add(f.value, f.key, f.label, { ownUnit: 'windows_exporter' }); break;
      case 'prometheus': add(f.value, f.key, f.label, { ownPath: `${WROOT('prometheus')}\\runtime\\` }); break;
      case 'grafana': add(f.value, f.key, f.label, { ownUnit: 'Grafana', ownPath: 'C:\\Program Files\\GrafanaLabs\\' }); break;
      default: add(f.value, f.key, f.label);
    }
  }
  const need = (mb: any) => Math.ceil(Number(mb || 0) * MB * HEADROOM);
  const storage: StorageCheck[] = [];
  const disk = (p: any, bytes: number) => { if (typeof p === 'string' && /^[A-Za-z]:\\/.test(p) && bytes > 0) storage.push({ path: p, bytes }); };
  switch (id) {
    case 'tomcat': disk(v.install_root || 'C:\\Apache', need(v.storage_mb)); break;
    case 'postgresql': disk((Array.isArray(v.instances) && v.instances[0]?.data_directory) || 'C:\\PostgreSQL', need(v.storage_mb)); break;
    case 'docker': disk('C:\\ProgramData\\docker', need(v.storage_mb)); break;
    case 'nginx': disk('C:\\', need(v.storage_mb)); break;
    case 'iis': disk(v.site_path || 'C:\\inetpub\\wwwroot', need(v.storage_mb)); break;
    case 'windows-exporter': disk('C:\\', need(v.storage_mb)); break;
    case 'prometheus': disk(v.data_dir || 'C:\\ProgramData\\KubeForge\\prometheus\\data', need(v.storage_mb)); break;
    case 'grafana': disk('C:\\Program Files', need(v.storage_mb)); break;
    default: break;
  }
  return { software: id, os: 'windows', ports, storage };
}

/** Ports, owning unit and storage the real script will need, from the saved form values. */
function plan(id: string, values: any = {}, os = 'linux'): PreflightPlan {
  if (os === 'windows') return planWindows(id, values);
  const v = values || {};
  const ports: PortCheck[] = [];
  const add = (port: any, fieldKey: string, label: string, ownUnit = '') => {
    const p = int(port);
    if (Number.isInteger(p) && p > 0 && p <= 65535 && !ports.some((x) => x.port === p)) ports.push({ port: p, fieldKey, label, ownUnit });
  };
  for (const f of catalog.portFields(id, 'linux', v)) {
    const m = /^([A-Za-z_][\w-]*)\[(\d+)\]\./.exec(f.key);
    const row = m ? (v[m[1] as string] || [])[Number(m[2])] || {} : {};
    const name = reEscape(String(row.name || 'main'));
    switch (id) {
      case 'tomcat':
        // HTTP, shutdown (port+1) and redirect (port+2) all belong to one instance.
        add(f.value, f.key, `${f.label}`, `tomcat-${name}\\.service`);
        add(int(f.value) + 1, f.key, `${f.label} (shutdown port ${int(f.value) + 1})`, `tomcat-${name}\\.service`);
        add(int(f.value) + 2, f.key, `${f.label} (redirect port ${int(f.value) + 2})`, `tomcat-${name}\\.service`);
        break;
      case 'wildfly':
        add(f.value, f.key, f.label, `wildfly-${name}\\.service`);
        add(9990 + (int(f.value) - 8080), f.key, `${f.label} (management port ${9990 + (int(f.value) - 8080)})`, `wildfly-${name}\\.service`);
        break;
      case 'nginx': add(f.value, f.key, f.label, `nginx-${name}\\.service`); break;
      case 'postgresql': add(f.value, f.key, f.label, `postgresql-${name}\\.service`); break;
      case 'redis': add(f.value, f.key, f.label, `redis-${name}\\.service`); break;
      case 'node-exporter': add(f.value, f.key, f.label, 'node-exporter\\.service'); break;
      case 'prometheus': add(f.value, f.key, f.label, 'prometheus\\.service'); break;
      case 'grafana': add(f.value, f.key, f.label, 'grafana-server\\.service'); break;
      case 'mysql': add(f.value, f.key, f.label, 'mysqld?\\.service'); break;
      case 'harbor':
        if (f.key === 'https_port' && !(v.https === true || v.https === 'true')) break;
        add(f.value, f.key, f.label, 'kubeforge-harbor');
        break;
      default: add(f.value, f.key, f.label, '');
    }
  }

  const need = (mb: any) => Math.ceil(Number(mb || 0) * MB * HEADROOM);
  const storage: StorageCheck[] = [];
  const disk = (p: any, bytes: number) => { if (typeof p === 'string' && p.startsWith('/') && bytes > 0) storage.push({ path: p, bytes }); };
  switch (id) {
    case 'tomcat': disk(v.install_root || '/opt', need(v.storage_mb)); break;
    case 'wildfly': disk(v.install_base || '/opt', need(v.storage_mb)); break;
    case 'postgresql': {
      const first = Array.isArray(v.instances) && v.instances[0] ? v.instances[0].data_directory : null;
      disk(first || '/var/lib/postgresql', need(v.storage_mb));
      break;
    }
    case 'mysql': disk('/var/lib/mysql', need(v.storage_mb)); break;
    case 'docker': disk('/var/lib/docker', need(v.storage_mb)); break;
    case 'nginx': disk('/', need(v.storage_mb)); break;
    case 'redis': disk(v.data_dir || '/var/lib/redis-instances', need(v.storage_mb)); break;
    case 'node-exporter': disk('/usr/local', need(v.storage_mb)); break;
    case 'prometheus': disk(v.data_dir || '/var/lib/prometheus', need(v.storage_mb)); break;
    case 'grafana': disk('/var/lib/grafana', need(v.storage_mb)); break;
    case 'harbor': disk(v.data_dir || '/data/harbor', 40 * 1024 * MB); break; // Harbor's documented minimum
    default: break;
  }
  return { software: id, ports, storage };
}

function scriptText(driver: any, os = 'linux') {
  return fs.readFileSync(path.join(driver.scriptDir(), os === 'windows' ? 'Preflight.ps1' : 'Preflight.sh'), 'utf8');
}

/** The -SpecB64 payload of Preflight.ps1 (JSON, base64: no quoting issues on the WinRM command line). */
function windowsSpec(p: PreflightPlan, waitSeconds = WIN_WAIT_SECONDS) {
  const spec = {
    software: p.software,
    waitSeconds,
    nginxRoot: NGINX_WIN_RUNTIME,
    ports: p.ports.map((x) => ({ port: x.port, ownService: x.ownUnit || '', ownPath: x.ownPath || '', ownHttpSys: Boolean(x.ownHttpSys) })),
    storage: p.storage,
  };
  return Buffer.from(JSON.stringify(spec), 'utf8').toString('base64');
}

function command(p: PreflightPlan, lockWait = 120) {
  const args = ['--software', p.software, '--lock-wait', String(lockWait)];
  for (const x of p.ports) args.push('--port', `${x.port}:${x.ownUnit}`);
  for (const s of p.storage) args.push('--storage', `${s.path}:${s.bytes}`);
  return `bash -s -- ${args.map(shellSingleQuote).join(' ')}`;
}

function parse(stdout: string) {
  const findings: any[] = [];
  let done = false;
  for (const line of String(stdout || '').split(/\r?\n/)) {
    if (line.trim() === 'KF_PF_DONE') done = true;
    if (!line.startsWith('KF_PF ')) continue;
    try { findings.push(JSON.parse(line.slice(6))); } catch { /* ignore a malformed line */ }
  }
  return { findings, done };
}

const gib = (n: number) => `${(n / (1024 * MB)).toFixed(1)} GiB`;

/**
 * Classifies findings. `ports` lists the conflicting port fields; `host` holds
 * repairable host failures, phrased like the error the script would have hit,
 * so KubeForge AI and the investigator playbooks match them.
 */
function evaluate(p: PreflightPlan, findings: any[]) {
  const portConflicts: any[] = [];
  for (const f of findings.filter((x) => x.check === 'port' && x.status === 'busy' && !x.owned)) {
    const c = p.ports.find((x) => x.port === Number(f.port));
    if (!c) continue;
    portConflicts.push({ port: c.port, fieldKey: c.fieldKey, label: c.label, pid: f.pid || null, process: f.process || null, unit: f.unit || null });
  }
  const lowStorage = findings.filter((x) => x.check === 'storage' && x.status === 'low')
    .map((x) => ({ path: x.path, probe: x.probe, required: x.required, free: x.free }));
  const foreign = findings.filter((x) => x.check === 'present' && x.status === 'present' && !x.owned)
    .map((x) => ({ software: x.software, path: x.path }));
  const host: string[] = [];
  for (const x of findings) {
    if (x.check === 'apt_cdrom') host.push(`E: apt source ${x.file} still lists the installation media: ${x.line} (file:/cdrom/dists/.../Release is not available; failed to fetch cdrom)`);
    if (x.check === 'dpkg_interrupted') host.push(`E: dpkg was interrupted, you must manually run 'dpkg --configure -a' to correct the problem. dpkg --audit: ${x.detail}`);
    if (x.check === 'msi_busy' && x.status === 'bad') host.push(`Windows Installer is busy: another installation is already in progress (Global\\_MSIExecute held${x.detail ? ` by ${x.detail}` : ''}; waited ${x.waited}s). Error 1618 would follow.`);
    if (x.check === 'apt_lock') {
      if (x.status === 'bad') host.push(`E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process ${x.pid} (${x.process}); waited ${x.waited}s`);
    }
  }
  const waitedForLock = findings.find((x) => (x.check === 'apt_lock' || x.check === 'msi_busy') && x.status === 'ok');
  const reboot = findings.find((x) => x.check === 'reboot_pending' && x.status === 'bad');
  return { portConflicts, lowStorage, foreign, host, rebootPending: reboot ? String(reboot.detail || 'Windows') : null, waitedForLock: waitedForLock ? waitedForLock.waited : 0 };
}

/** Runs the check on the VM (as root). Returns null when it could not run; the install then proceeds as before. */
async function run(driver: any, r: any, p: PreflightPlan, { lockWait = 120, id = p.software } = {}) {
  let x: any;
  if (p.os === 'windows') {
    // Too large for one WinRM command line: upload next to the install script, then run it.
    await driver.putFile(r, id, 'script/Preflight.ps1', scriptText(driver, 'windows'));
    const file = `${driver.root(id)}\\script\\Preflight.ps1`;
    // Loaded as a script block, so the VM's execution policy cannot block it.
    x = await r.ps(`& ([scriptblock]::Create([IO.File]::ReadAllText('${file.replace(/'/g, "''")}'))) -SpecB64 '${windowsSpec(p)}'`);
  } else {
    x = await r.sh(command(p, lockWait), { stdin: scriptText(driver) });
  }
  const parsed = parse(x.stdout);
  if (!parsed.done) return { ok: false, error: String(x.stderr || x.stdout || `exit ${x.code}`).slice(0, 500), ...evaluate(p, []) };
  return { ok: true, error: null, findings: parsed.findings, ...evaluate(p, parsed.findings) };
}

function lowStorageMessage(label: string, low: any[]) {
  return `${label} needs more free disk space before it can be installed: ${low.map((s) => `${s.path} has ${gib(s.free)} free on ${s.probe}, ${gib(s.required)} required (estimate + 20%)`).join('; ')}. Nothing was installed. Free space on the VM (or extend the disk), or re-submit the form with a smaller estimate or another directory, then run again.`;
}

function rebootMessage(label: string, vmName: string, detail: string) {
  return `${vmName} has a pending Windows reboot (${detail}). Installing ${label} now can fail or hang until the VM restarts. Nothing was installed. Restart the VM (for example Restart-Computer from an Administrator PowerShell, or from your hypervisor), wait until it is reachable again, then confirm below and KubeForge will run the checks again.`;
}

function portMessage(label: string, vmName: string, conflicts: any[]) {
  const list = conflicts.map((c) => `${c.port} (${c.label}) is used by ${c.process || 'another process'}${c.pid ? ` PID ${c.pid}` : ''}`).join('; ');
  return `KubeForge checked ${vmName} before installing ${label}: port ${list}. Nothing was installed yet, so a new port will be applied cleanly. Choose a free port below, or keep the current port and confirm that KubeForge should stop the exact process using it.`;
}

export default { plan, command, windowsSpec, parse, evaluate, run, lowStorageMessage, portMessage, rebootMessage };
export { plan, command, windowsSpec, parse, evaluate, run, lowStorageMessage, portMessage, rebootMessage };
