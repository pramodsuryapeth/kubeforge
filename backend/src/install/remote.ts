import sshClient from '../services/sshClient.ts';
import mod_13 from '../services/cryptoVault.ts';
import mod_14 from '../services/shellQuote.ts';
const { getCredential } = mod_13;
const { shellSingleQuote } = mod_14;

function lineSplitter(onLine: any) {
  let buf = '';
  return {
    push(chunk: any) {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '');
        buf = buf.slice(i + 1);
        if (onLine) onLine(line);
      }
    },
    flush() { if (buf && onLine) onLine(buf.replace(/\r$/, '')); buf = ''; },
  };
}

import type { AppError } from '../types.ts';

export interface ShResult { code: number; stdout: string; stderr: string; }

function makeRemote(conn: any, credential: any) {
  const password = credential.authType === 'password' ? credential.secret : '';
  let sudoNeedsPw: boolean | null = null;

  /**
   * `sudo -S` reads the password from stdin only when it actually has to
   * authenticate. If the sudo timestamp is still valid (or the account has
   * NOPASSWD), it consumes nothing, so the password line stays in stdin and
   * the next reader - typically `base64 -d` in writeFile - receives the
   * password prepended to the payload and fails with "base64: invalid input".
   * Probe with `sudo -n` on the same bash wrapper and include the password line only when sudo will
   * consume it.
   */
  async function sudoNeedsPassword(): Promise<boolean> {
    // Probe once per connection: the answer only changes when the sudo timestamp
    // expires, and repeating the probe would double every command's round trips.
    if (sudoNeedsPw === null) sudoNeedsPw = (await raw("sudo -n -p '' bash -c ':'")).code !== 0;
    return sudoNeedsPw;
  }

  /** Runs `command` as root via `sudo -S bash -c`. `stdin` is written after the sudo password line. */
  async function sh(command: any, { stdin = '', onLine = null } = {}): Promise<ShResult> {
    // Send the password line whenever sudo will ask for one, even with an empty
    // payload: `sudo -S` reads a line unconditionally in that case.
    const prefix = await sudoNeedsPassword() ? `${password}\n` : '';
    return new Promise<ShResult>((resolve, reject) => {
      const finalCommand = `sudo -S -p '' bash -c ${shellSingleQuote(command)}`;
      conn.exec(finalCommand, (err: any, stream: any) => {
        if (err) return reject(err);
        let stdout = '';
        let stderr = '';
        const out = lineSplitter(onLine);
        const errOut = lineSplitter(onLine);
        stream.on('data', (d: any) => { const t = d.toString(); stdout += t; out.push(t); });
        stream.stderr.on('data', (d: any) => { const t = d.toString(); stderr += t; errOut.push(t); });
        stream.on('close', (code: any) => {
          out.flush(); errOut.flush();
          resolve({ code: code === null ? 1 : code, stdout, stderr });
        });
        stream.end(`${prefix}${stdin}`);
      });
    });
  }

  /** Runs `command` exactly as given (no sudo): used for the Windows domain controller over OpenSSH. */
  function raw(command: any, { stdin = '', onLine = null } = {}): Promise<ShResult> {
    return new Promise<ShResult>((resolve, reject) => {
      conn.exec(command, (err: any, stream: any) => {
        if (err) return reject(err);
        let stdout = ''; let stderr = '';
        const out = lineSplitter(onLine); const errOut = lineSplitter(onLine);
        stream.on('data', (d: any) => { const t = d.toString(); stdout += t; out.push(t); });
        stream.stderr.on('data', (d: any) => { const t = d.toString(); stderr += t; errOut.push(t); });
        stream.on('close', (code: any) => { out.flush(); errOut.flush(); resolve({ code: code === null ? 1 : code, stdout, stderr }); });
        stream.end(stdin);
      });
    });
  }

  async function writeFile(path: any, content: any, mode = '0600') {
    const q = shellSingleQuote(path);
    const b64 = (Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')).toString('base64').replace(/(.{76})/g, '$1\n');
    const r = await sh(`mkdir -p "$(dirname ${q})" && base64 -d > ${q}.kf-tmp && chmod ${mode} ${q}.kf-tmp && mv -f ${q}.kf-tmp ${q}`, { stdin: `${b64}\n` });
    if (r.code !== 0) throw new Error(`Could not write ${path}: ${r.stderr || r.stdout}`);
  }

  /** Returns a Buffer, or null if the file does not exist. */
  async function readFile(path: any) {
    const q = shellSingleQuote(path);
    const r = await sh(`[ -f ${q} ] && base64 -w0 < ${q}`);
    if (r.code !== 0) return null;
    return Buffer.from(r.stdout.trim(), 'base64');
  }

  return { sh, raw, writeFile, readFile, credential };
}

/** Opens one SSH connection to the VM, runs fn(remote), and always closes it. */
async function withVm(vm: any, fn: any, opts?: any) {
  const credential = await getCredential(vm.credentialRef);
  if (!credential) {
    const err: AppError = new Error(`No credential registered for "${vm.credentialRef}" — add it on the Vault page`);
    err.status = 400;
    throw err;
  }
  return sshClient.withConnection(vm, credential, (conn: any) => fn(makeRemote(conn, credential)), opts);
}

export default { withVm, makeRemote };

export { withVm };
export { makeRemote };
