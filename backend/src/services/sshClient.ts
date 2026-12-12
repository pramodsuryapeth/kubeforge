import crypto from 'crypto';
import mod_62 from 'ssh2';
import type { Client as SshClient } from 'ssh2';
import mod_63 from './shellQuote.ts';
const { Client } = mod_62;
const { shellSingleQuote } = mod_63;

// Handshake budget. 10s was too short on VPN / mobile links (1.5-2s logins,
// 200ms+ spikes): one slow handshake failed a whole repair step.
const DEFAULT_TIMEOUT_MS = Number(process.env.SSH_READY_TIMEOUT_MS || 25000);
const CONNECT_RETRIES = Math.max(0, Number(process.env.SSH_CONNECT_RETRIES ?? 3));

/** Network blips worth another connection attempt. Auth and host-key errors are never retried. */
function isTransientSshError(err: any): boolean {
  const text = `${(err && err.code) || ''} ${(err && err.level) || ''} ${(err && err.message) || err || ''}`;
  if (/host key|authentication|auth methods|permission denied|all configured authentication methods failed/i.test(text)) return false;
  return /timed out while waiting for handshake|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|EPIPE|connection lost before handshake|client-timeout|socket hang up|keepalive timeout/i.test(text);
}

export interface SshExecResult {
  stdout: string;
  stderr: string;
  code: number;
}

/** ssh2 Client with the additional host-key metadata KubeForge attaches on ready. */
export interface KubeForgeConnection extends SshClient {
  kubeforgeHostKey?: string;
  kubeforgeHostKeyPinned?: boolean;
}

/**
 * SSH host-key trust.
 *
 * ssh2 performs no host verification by default. We add explicit verification:
 *  - if vm.sshHostKeyFingerprint is set, the presented key MUST match;
 *  - otherwise `tofu` trusts once and exposes the fingerprint so the caller can
 *    pin it on the VM record; `strict` refuses unknown keys.
 * `KF_SSH_HOST_KEY_POLICY=strict` forces strict globally.
 */
function normaliseSshFingerprint(value: any) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (text.startsWith('SHA256:')) return `SHA256:${text.slice('SHA256:'.length).replace(/=+$/, '')}`;
  // raw hex -> OpenSSH base64 sha256
  const hex = text.replace(/^SHA256\s*/i, '').replace(/[^a-fA-F0-9]/g, '');
  if (hex.length === 64) return `SHA256:${Buffer.from(hex, 'hex').toString('base64').replace(/=+$/, '')}`;
  return text;
}

function fingerprintSshKey(key: any) {
  const buf = Buffer.isBuffer(key) ? key : Buffer.from(key);
  return `SHA256:${crypto.createHash('sha256').update(buf).digest('base64').replace(/=+$/, '')}`;
}

function sshHostKeyPolicy(vm: any) {
  const globalPolicy = String(process.env.KF_SSH_HOST_KEY_POLICY || '').trim().toLowerCase();
  const vmPolicy = String((vm && vm.sshHostKeyPolicy) || '').trim().toLowerCase();
  return globalPolicy === 'strict' || vmPolicy === 'strict' ? 'strict' : 'tofu';
}

function connect(vm: any, credential: any, { timeout = DEFAULT_TIMEOUT_MS } = {}): Promise<KubeForgeConnection> {
  return new Promise<KubeForgeConnection>((resolve, reject) => {
    const conn: KubeForgeConnection = new Client();
    const pinned = normaliseSshFingerprint(vm && (vm.sshHostKeyFingerprint || vm.hostKeyFingerprint));
    const policy = sshHostKeyPolicy(vm);
    let presented = '';

    const config: any = {
      host: vm.ip,
      port: vm.port || 22,
      username: credential.username,
      readyTimeout: timeout,
      // long-running installs (Docker, Harbor image pulls) stay quiet for minutes; keep the session alive
      keepaliveInterval: 15000,
      keepaliveCountMax: 20,
      hostVerifier: (key: any, callback?: any) => {
        presented = fingerprintSshKey(key);
        let ok = true;
        let reason = '';
        if (pinned) {
          ok = presented === pinned;
          if (!ok) reason = `SSH host key mismatch for ${vm.ip}: pinned ${pinned}, presented ${presented}`;
        } else if (policy === 'strict') {
          ok = false;
          reason = `SSH host key for ${vm.ip} is not pinned and policy is strict`;
        }
        if (callback) {
          callback(ok);
          return undefined;
        }
        return ok;
      },
    };

    if (credential.authType === 'ssh-key') {
      config.privateKey = credential.secret;
      if (credential.passphrase) config.passphrase = credential.passphrase;
    } else {
      config.password = credential.secret;
    }

    let settled = false;
    conn.on('ready', () => {
      if (settled) return;
      settled = true;
      (conn as KubeForgeConnection).kubeforgeHostKey = presented;
      (conn as KubeForgeConnection).kubeforgeHostKeyPinned = Boolean(pinned);
      resolve(conn);
    });
    conn.on('error', (err: any) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    conn.connect(config);
  });
}

/**
 * Runs `command` over an already-open connection. With `sudo: true`, wraps
 * it as `sudo -S -p '' bash -c '<command>'` and writes the credential's
 * password to the sudo prompt over stdin (never as a CLI argument, so it
 * never appears in `ps`). For key-based auth with no password, this relies
 * on the remote user having passwordless (NOPASSWD) sudo configured for
 * automation — see README.md.
 */
function exec(conn: any, command: any, { sudo = false, password = null }: { sudo?: boolean; password?: string | null } = {}): Promise<SshExecResult> {
  return new Promise<SshExecResult>((resolve, reject) => {
    const finalCommand = sudo
      ? `sudo -S -p '' bash -c ${shellSingleQuote(command)}`
      : command;

    conn.exec(finalCommand, (err: any, stream: any) => {
      if (err) return reject(err);

      let stdout = '';
      let stderr = '';

      stream.on('close', (code: any) => {
        resolve({ stdout: stdout.trim(), stderr: stderr.trim(), code: code === null ? 1 : code });
      });
      stream.on('data', (data: any) => { stdout += data.toString(); });
      stream.stderr.on('data', (data: any) => { stderr += data.toString(); });

      if (sudo) {
        stream.write(`${password || ''}\n`);
      }
    });
  });
}

/** Opens a connection, runs `fn(conn)`, and always closes the connection afterward. */
async function withConnection<T>(vm: any, credential: any, fn: (conn: KubeForgeConnection) => T | Promise<T>, opts?: any): Promise<T> {
  // Only the connection is retried: once connected, a command runs exactly
  // once, because re-running a half-finished change is not always safe.
  let conn: KubeForgeConnection | null = null;
  for (let attempt = 0; ; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      conn = await connect(vm, credential, opts);
      break;
    } catch (err) {
      if (attempt >= CONNECT_RETRIES || !isTransientSshError(err)) throw err;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, Math.min(15000, 2000 * 2 ** attempt)));
    }
  }
  try {
    return await fn(conn);
  } finally {
    conn.end();
  }
}

export default { connect, exec, withConnection, shellSingleQuote, DEFAULT_TIMEOUT_MS, fingerprintSshKey, normaliseSshFingerprint, isTransientSshError };
export { isTransientSshError };

export { connect };
export { exec };
export { withConnection };
export { shellSingleQuote };
export { DEFAULT_TIMEOUT_MS };
export { fingerprintSshKey };
export { normaliseSshFingerprint };
