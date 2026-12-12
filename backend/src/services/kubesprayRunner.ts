/**
 * Runs Ansible (Kubespray) against project VMs safely.
 *
 * Before 2026-12-12 the Kubespray adapter called ansible-playbook with only an
 * inventory: no SSH password or key, no sudo password, no known_hosts, no
 * timeout. This module gives every run:
 *  - a private 0700 temp dir holding credentials (0600), deleted afterwards;
 *    secrets never go into the shared /kubespray volume or the log;
 *  - host keys from ssh-keyscan, checked against the pinned fingerprint,
 *    with StrictHostKeyChecking=yes (no blind trust);
 *  - SSH keepalives, connection retries and multiplexing for flaky links;
 *  - a reachability + sudo check before the playbook, so auth and network
 *    problems fail in seconds with a clear cause instead of deep in cluster.yml;
 *  - streamed progress, a hard timeout, and the failing host/task/message
 *    extracted so the AI repairs the right VM.
 */
import { spawn, execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import mod_46 from './cryptoVault.ts';
import sshClient from './sshClient.ts';

const { getCredential } = mod_46;
const execFileAsync = promisify(execFile);

export interface AnsibleFailure { host: string; task: string; kind: 'failed' | 'unreachable'; message: string }
export interface AnsibleResult { code: number; timedOut: boolean; output: string; failures: AnsibleFailure[]; recap: string }

export interface AnsibleContext {
  dir: string;
  env: Record<string, string>;
  secretsInventory: string;
  secrets: string[];
  cleanup: () => void;
}

const DEFAULT_PLAYBOOK_MINUTES = 90;

/** SHA256 fingerprint of one known_hosts line's key blob, OpenSSH style. */
function lineFingerprint(line: string): string {
  const blob = line.trim().split(/\s+/)[2] || '';
  if (!blob) return '';
  return `SHA256:${crypto.createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64').replace(/=+$/, '')}`;
}

/** Scans a VM's host keys and keeps only the trusted ones. Throws on a mismatch. */
async function trustedHostKeys(vm: any): Promise<string[]> {
  const port = String(vm.port || 22);
  let scanned = '';
  for (let attempt = 0; attempt < 3 && !scanned.trim(); attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const { stdout } = await execFileAsync('ssh-keyscan', ['-T', '15', '-p', port, vm.ip], { timeout: 30000 });
      scanned = stdout;
    } catch (err: any) {
      scanned = (err && err.stdout) || '';
    }
  }
  const lines = scanned.split('\n').filter((l) => l.trim() && !l.startsWith('#'));
  if (!lines.length) throw new Error(`could not read the SSH host key of ${vm.name} (${vm.ip}:${port}); is sshd reachable?`);
  const pinned = sshClient.normaliseSshFingerprint(vm.sshHostKeyFingerprint || vm.hostKeyFingerprint);
  if (!pinned) {
    const strict = String(process.env.KF_SSH_HOST_KEY_POLICY || vm.sshHostKeyPolicy || '').toLowerCase() === 'strict';
    if (strict) throw new Error(`SSH host key for ${vm.ip} is not pinned and policy is strict`);
    return lines; // trust on first use, same policy as the SSH client
  }
  const matching = lines.filter((l) => lineFingerprint(l) === pinned);
  if (!matching.length) throw new Error(`SSH host key mismatch for ${vm.name} (${vm.ip}): pinned ${pinned}, presented ${lines.map(lineFingerprint).join(', ')}`);
  return matching;
}

/** YAML scalar that Ansible will not template ({{ }} in a password stays literal). */
function unsafe(value: string): string {
  return `!unsafe ${JSON.stringify(value)}`;
}

/** Creates the private run directory: known_hosts, a secrets inventory and the SSH options. */
export async function prepareAnsible(vms: any[]): Promise<AnsibleContext> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-ansible-'));
  fs.chmodSync(dir, 0o700);
  const cleanup = () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } };
  try {
    const secrets: string[] = [];
    const known: string[] = [];
    const hostBlocks: string[] = [];
    for (const vm of vms) {
      // eslint-disable-next-line no-await-in-loop
      const credential = await getCredential(vm.credentialRef);
      if (!credential) throw new Error(`No credential for "${vm.credentialRef}" (${vm.name})`);
      // eslint-disable-next-line no-await-in-loop
      known.push(...await trustedHostKeys(vm));
      const lines = [`    ${vm.name}:`, `      ansible_user: ${unsafe(credential.username || vm.username || 'root')}`];
      if (credential.authType === 'ssh-key') {
        if (credential.passphrase) throw new Error(`${vm.name}: Kubespray cannot use a passphrase-protected SSH key; store a key without a passphrase or use a password credential`);
        const keyFile = path.join(dir, `${crypto.randomBytes(6).toString('hex')}.key`);
        const key = String(credential.secret || '').replace(/\r\n/g, '\n');
        fs.writeFileSync(keyFile, key.endsWith('\n') ? key : `${key}\n`, { mode: 0o600 });
        lines.push(`      ansible_ssh_private_key_file: ${JSON.stringify(keyFile)}`);
      } else {
        lines.push(`      ansible_password: ${unsafe(credential.secret)}`, `      ansible_become_password: ${unsafe(credential.secret)}`);
        secrets.push(String(credential.secret));
      }
      hostBlocks.push(lines.join('\n'));
    }
    fs.writeFileSync(path.join(dir, 'known_hosts'), `${known.join('\n')}\n`, { mode: 0o600 });
    const secretsInventory = path.join(dir, 'secrets.yml');
    fs.writeFileSync(secretsInventory, ['all:', '  hosts:', ...hostBlocks, ''].join('\n'), { mode: 0o600 });
    fs.mkdirSync(path.join(dir, 'tmp'), { mode: 0o700 });

    const sshArgs = [
      `-o UserKnownHostsFile=${path.join(dir, 'known_hosts')}`,
      '-o StrictHostKeyChecking=yes',
      '-o ServerAliveInterval=15',
      '-o ServerAliveCountMax=8',
      '-o ConnectTimeout=30',
      '-o ControlMaster=auto',
      '-o ControlPersist=120s',
    ].join(' ');
    const env: Record<string, string> = {
      ANSIBLE_HOST_KEY_CHECKING: 'True',
      ANSIBLE_SSH_ARGS: sshArgs,
      ANSIBLE_SSH_CONTROL_PATH_DIR: path.join(dir, 'cp'),
      ANSIBLE_SSH_RETRIES: process.env.ANSIBLE_SSH_RETRIES || '5',
      ANSIBLE_TIMEOUT: process.env.ANSIBLE_TIMEOUT || '60',
      ANSIBLE_PIPELINING: 'True',
      ANSIBLE_RETRY_FILES_ENABLED: 'False',
      ANSIBLE_NOCOLOR: '1',
      ANSIBLE_FORCE_COLOR: '0',
      ANSIBLE_LOCAL_TEMP: path.join(dir, 'tmp'),
      ANSIBLE_DEPRECATION_WARNINGS: 'False',
      ANSIBLE_PYTHON_INTERPRETER: 'auto_silent',
    };
    return { dir, env, secretsInventory, secrets, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

/** Removes every secret value from text before it reaches a log, the AI or the database. */
export function redact(text: string, secrets: string[]): string {
  let out = String(text || '');
  for (const s of secrets) if (s && s.length >= 3) out = out.split(s).join('********');
  return out;
}

const TASK_LINE = /^TASK \[(.+?)\]/;
const PLAY_LINE = /^PLAY \[(.+?)\]/;
const FATAL_LINE = /^(?:fatal|failed): \[([^\]]+)\](?: => \(item=[^)]*\))?: (FAILED|UNREACHABLE)! => (.*)$/;

/** Pulls the readable message out of Ansible's JSON-ish failure payload. */
function failureMessage(payload: string): string {
  const text = String(payload || '').trim();
  try {
    const data = JSON.parse(text);
    const parts = [data.msg, data.stderr, data.reason, data.message].filter((p) => typeof p === 'string' && p.trim());
    if (Array.isArray(data.results)) {
      for (const r of data.results) if (r && r.failed && r.msg) parts.push(String(r.msg));
    }
    if (parts.length) return parts.join(' | ').slice(0, 1500);
  } catch { /* not JSON */ }
  return text.slice(0, 1500);
}

/** Parses failed/unreachable hosts and their task from Ansible output. */
export function parseAnsibleFailures(output: string): AnsibleFailure[] {
  const failures: AnsibleFailure[] = [];
  const lines = String(output || '').split('\n');
  let task = '';
  lines.forEach((line, i) => {
    const t = line.match(TASK_LINE);
    if (t) { task = t[1] || ''; return; }
    const f = line.match(FATAL_LINE);
    // "...ignoring" on the next line means the playbook tolerates this failure
    if (!f || /^\.\.\.ignoring/.test((lines[i + 1] || '').trim())) return;
    failures.push({ host: f[1] || '', task, kind: f[2] === 'UNREACHABLE' ? 'unreachable' : 'failed', message: failureMessage(f[3] || '') });
  });
  return failures;
}

/** Runs ansible or ansible-playbook with streamed progress, redaction and a hard timeout. */
export function runAnsible(binary: 'ansible' | 'ansible-playbook', args: string[], ctx: AnsibleContext, options: {
  cwd: string; onLog?: (entry: any) => void; label: string; timeoutMs?: number; stage?: string;
}): Promise<AnsibleResult> {
  const timeoutMs = options.timeoutMs || Number(process.env.KUBESPRAY_TIMEOUT_MINUTES || DEFAULT_PLAYBOOK_MINUTES) * 60000;
  const stage = options.stage || 'provisioning';
  const log = (command: string, output: string) => options.onLog && options.onLog({ time: new Date().toISOString(), host: 'cluster', command, output, stage });
  return new Promise((resolve) => {
    const child = spawn(binary, args, { cwd: options.cwd, env: { ...process.env, ...ctx.env }, stdio: ['ignore', 'pipe', 'pipe'] });
    const kept: string[] = [];
    let buffer = '';
    let timedOut = false;
    let lastTaskLog = 0;
    let task = '';
    const take = (chunk: Buffer) => {
      buffer += redact(chunk.toString('utf8'), ctx.secrets);
      const parts = buffer.split('\n');
      buffer = parts.pop() || '';
      for (const line of parts) {
        kept.push(line);
        if (kept.length > 4000) kept.splice(0, kept.length - 4000);
        const play = line.match(PLAY_LINE);
        const t = line.match(TASK_LINE);
        if (play) log(`${options.label}: play "${play[1]}"`, '[RUNNING]');
        else if (t) {
          task = t[1] || '';
          // one progress line at most every 20s keeps the log readable
          if (Date.now() - lastTaskLog > 20000) { lastTaskLog = Date.now(); log(`${options.label}: ${task}`, '[RUNNING]'); }
        } else if (FATAL_LINE.test(line)) log(`${options.label}: ${task || 'task'} failed`, `[ERROR] ${line.slice(0, 1200)}`);
      }
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 10000).unref();
    }, timeoutMs);
    const finish = (code: number) => {
      clearTimeout(timer);
      if (buffer) kept.push(buffer);
      const output = kept.join('\n');
      const recapAt = output.lastIndexOf('PLAY RECAP');
      resolve({ code: timedOut ? 124 : code, timedOut, output, failures: parseAnsibleFailures(output), recap: recapAt >= 0 ? output.slice(recapAt, recapAt + 1500) : '' });
    };
    child.on('error', (err) => { kept.push(`[spawn error] ${err.message}`); finish(127); });
    child.on('close', (code) => finish(typeof code === 'number' ? code : 1));
  });
}

/** One readable error text for the AI: the first real failure plus the tail of the output. */
export function describeAnsibleFailure(result: AnsibleResult, label: string): string {
  if (result.timedOut) return `${label} timed out after ${process.env.KUBESPRAY_TIMEOUT_MINUTES || DEFAULT_PLAYBOOK_MINUTES} minutes\n${result.output.slice(-3000)}`;
  const first = result.failures[0];
  const head = first
    ? `${first.kind === 'unreachable' ? 'UNREACHABLE' : 'FAILED'} on ${first.host} during task "${first.task}": ${first.message}`
    : `${label} exited with code ${result.code}`;
  return `${head}\n${result.recap}\n${result.output.slice(-2500)}`.trim();
}

export default { prepareAnsible, runAnsible, parseAnsibleFailures, describeAnsibleFailure, redact };
