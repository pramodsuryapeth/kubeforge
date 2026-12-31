/**
 * Waits for a VM to restart, then lets the caller continue on its own.
 *
 * "The port answers" is not enough to know a VM came back: right after a
 * reboot is requested the old system still answers for a while. So a restart is
 * proven by uptime (it is lower than it would be without a restart), read
 * through the normal login (SSH or WinRM). Uptime is used instead of the boot
 * time because joining a domain can change the VM's clock.
 *
 * KubeForge never restarts or powers on a VM here; it only watches.
 */
import net from 'net';
import sshClient from './sshClient.ts';
import winrm from '../install/winrm.ts';
import mod_vault from './cryptoVault.ts';
const { getCredential } = mod_vault;

const MINUTE = 60 * 1000;
const SLACK_SECONDS = 30;
const minutes = (name: string, fallback: number) => {
  const raw = process.env[name];
  const n = raw === undefined || raw === '' ? NaN : Number(raw);
  return (Number.isFinite(n) && n >= 0 ? n : fallback) * MINUTE;
};
/** How long a VM may take to restart and become ready. */
const rebootTimeoutMs = () => minutes('KF_REBOOT_TIMEOUT_MINUTES', 45);
/** How long an install waits for the user to restart a VM (0 = do not wait). */
const restartWaitMs = () => minutes('KF_RESTART_WAIT_MINUTES', 30);

export interface UptimeMark { uptime: number; at: number }
export interface WaitResult { state: 'back' | 'timeout' | 'not_rebooted'; seconds: number; message: string }
type ProbeOptions = Pick<WaitOptions, 'run' | 'now' | 'probeTimeoutMs'>;
export interface WaitOptions {
  before: UptimeMark | null;
  timeoutMs?: number;
  /** Give up early when the VM keeps answering without ever restarting. */
  noRebootMs?: number;
  pollMs?: number;
  probeTimeoutMs?: number | undefined;
  /** PowerShell/shell that prints "ready" once the services needed next are up. */
  ready?: string;
  onUpdate?: ((message: string) => unknown) | undefined;
  /** Test seams. */
  portOpen?: (vm: any) => Promise<boolean>;
  run?: (vm: any, command: string) => Promise<string>;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
}

const UPTIME = {
  linux: 'cut -d" " -f1 /proc/uptime',
  windows: '$o=Get-CimInstance Win32_OperatingSystem;[int64]($o.LocalDateTime-$o.LastBootUpTime).TotalSeconds',
};
const uptimeCommand = (vm: any) => (vm.os === 'windows' ? UPTIME.windows : UPTIME.linux);
const defaultSleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function portFor(vm: any) {
  return Number(vm.port) || (vm.os === 'windows' ? (vm.winrmHttps === false ? 5985 : 5986) : 22);
}

/** Cheap "is it up?" check, so a VM that is off is not hit with login attempts. */
function tcpOpen(vm: any, timeoutMs = 4000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: vm.ip, port: portFor(vm) });
    const end = (open: boolean) => { socket.destroy(); resolve(open); };
    socket.setTimeout(timeoutMs, () => end(false));
    socket.once('connect', () => end(true));
    socket.once('error', () => end(false));
  });
}

/** Runs one read-only command through the VM's normal login. */
async function runOnVm(vm: any, command: string): Promise<string> {
  if (vm.os === 'windows') {
    const r = await winrm.withWinVm(vm, (remote: any) => remote.ps(command));
    if (r.code !== 0) throw new Error(r.stdout || 'WinRM command failed');
    return r.stdout;
  }
  const credential = await getCredential(vm.credentialRef);
  if (!credential) throw new Error(`No credential registered for "${vm.credentialRef}"`);
  const conn = await sshClient.connect(vm, credential);
  try {
    const r = await sshClient.exec(conn, command);
    if (r.code !== 0) throw new Error(r.stderr || `exit ${r.code}`);
    return r.stdout;
  } finally { conn.end(); }
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer within ${Math.round(ms / 1000)}s`)), ms); });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

async function readUptime(vm: any, opts: ProbeOptions = {}): Promise<UptimeMark> {
  const out = await withTimeout((opts.run || runOnVm)(vm, uptimeCommand(vm)), opts.probeTimeoutMs ?? 30000);
  const text = String(out).trim();
  const uptime = Number(text);
  if (!text || !Number.isFinite(uptime)) throw new Error(`could not read the uptime of ${vm.name}`);
  return { uptime, at: (opts.now || Date.now)() };
}

/** Uptime before the step that may restart the VM; null when it cannot be read. */
async function mark(vm: any, opts: ProbeOptions = {}): Promise<UptimeMark | null> {
  try { return await readUptime(vm, opts); } catch { return null; }
}

function hasRestarted(before: UptimeMark, current: UptimeMark) {
  return current.uptime < before.uptime + (current.at - before.at) / 1000 - SLACK_SECONDS;
}

/**
 * Resolves once the VM has restarted, accepts a login and (optionally) its
 * services are ready. Never throws for an unreachable VM.
 */
async function waitForReboot(vm: any, options: WaitOptions): Promise<WaitResult> {
  const now = options.now || Date.now;
  const sleep = options.sleep || defaultSleep;
  const portOpen = options.portOpen || tcpOpen;
  const run = options.run || runOnVm;
  const timeoutMs = options.timeoutMs ?? rebootTimeoutMs();
  const pollMs = options.pollMs ?? 10000;
  const started = now();
  const elapsed = () => Math.round((now() - started) / 1000);
  let sawDown = false;
  let restarted = false;
  let upSince: number | null = null;
  let last = '';
  let lastAt = 0;
  const update = (message: string) => {
    // Report every change, and repeat the same line at most once a minute.
    if (message === last && now() - lastAt < MINUTE) return;
    last = message; lastAt = now();
    if (options.onUpdate) options.onUpdate(`${message} (${elapsed()}s)`);
  };

  let reason = 'it is not answering';
  while (now() - started < timeoutMs) {
    if (!(await portOpen(vm))) {
      sawDown = true; upSince = null;
      reason = `port ${portFor(vm)} is not answering`;
      update(`${vm.name} is down or restarting; checking again every ${Math.round(pollMs / 1000)}s`);
    } else {
      try {
        const current = await readUptime(vm, { run, now, probeTimeoutMs: options.probeTimeoutMs });
        // Without a "before" value, being unreachable and then back is the best evidence available.
        restarted = restarted || (options.before ? hasRestarted(options.before, current) : sawDown);
        if (restarted) {
          const ready = !options.ready
            || /^ready\s*$/m.test(String(await withTimeout(run(vm, options.ready), options.probeTimeoutMs ?? 30000)));
          if (ready) return { state: 'back', seconds: elapsed(), message: `${vm.name} restarted and is ready` };
          reason = 'it restarted, but its services are not ready';
          update(`${vm.name} is back; waiting for its services to start`);
        } else {
          upSince = upSince ?? now();
          reason = 'it is running but has not restarted';
          update(`${vm.name} is still running; waiting for it to restart`);
          if (options.noRebootMs && now() - upSince >= options.noRebootMs) {
            return { state: 'not_rebooted', seconds: elapsed(), message: `${vm.name} is reachable but did not restart` };
          }
        }
      } catch (err) {
        reason = `login failed: ${String((err as Error).message).slice(0, 200)}`;
        update(`${vm.name} answers on port ${portFor(vm)} but is not ready for login yet`);
      }
    }
    await sleep(pollMs);
  }
  return {
    state: 'timeout', seconds: elapsed(),
    message: `${vm.name} was not ready after ${Math.round(timeoutMs / MINUTE)} minutes: ${reason}. Check that the VM is powered on, then start again; finished steps are skipped.`,
  };
}

/** Prints "ready" when a freshly promoted domain controller can serve the domain. */
const DC_READY = "$s=@(Get-Service NTDS,ADWS,DNS,Netlogon -ErrorAction Stop);if(@($s | Where-Object { $_.Status -ne 'Running' }).Count -eq 0){'ready'}else{'starting'}";

const MAX_REBOOTS = 2;

/**
 * Runs the DC script; when it stops for a reboot, waits for the DC and runs it
 * again, so the user does not have to. The script itself skips the promotion
 * once the server is in the domain.
 */
async function runDcThroughReboots(
  vm: any,
  runDc: () => Promise<any>,
  hooks: { onWaiting?: (message: string) => unknown; onUpdate?: (message: string) => unknown; onResume?: (message: string) => unknown } = {},
  options: Partial<WaitOptions> = {},
) {
  for (let reboots = 0; ; reboots += 1) {
    const before = await mark(vm, options);
    const result = await runDc();
    if (result.state !== 'waiting_for_reboot' || reboots >= MAX_REBOOTS) return result;
    if (hooks.onWaiting) await hooks.onWaiting(`${vm.name} is restarting. KubeForge will continue automatically when it is back.`);
    const back = await waitForReboot(vm, { ready: DC_READY, noRebootMs: 20 * MINUTE, onUpdate: hooks.onUpdate, ...options, before });
    if (back.state !== 'back') return { ...result, message: back.message };
    if (hooks.onResume) await hooks.onResume(`${back.message} after ${back.seconds}s; continuing the setup`);
  }
}

export default { waitForReboot, mark, runDcThroughReboots, restartWaitMs, rebootTimeoutMs };
export { waitForReboot, mark, runDcThroughReboots, restartWaitMs, rebootTimeoutMs, hasRestarted };
