/**
 * Everything KubeForge does to a VM for software installs goes through here: run a command as root
 * (streaming its output), write a file, read a file. No SFTP is needed (so it works for any SSH user
 * with sudo): files travel base64-encoded over the command's stdin.
 */
const sshClient = require('../services/sshClient');
const { getCredential } = require('../services/cryptoVault');
const { shellSingleQuote } = require('../services/shellQuote');

function lineSplitter(onLine) {
  let buf = '';
  return {
    push(chunk) {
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

function makeRemote(conn, credential) {
  const password = credential.authType === 'password' ? credential.secret : '';

  /** Runs `command` as root via `sudo -S bash -c`. `stdin` is written after the sudo password line. */
  function sh(command, { stdin = '', onLine = null } = {}) {
    return new Promise((resolve, reject) => {
      const finalCommand = `sudo -S -p '' bash -c ${shellSingleQuote(command)}`;
      conn.exec(finalCommand, (err, stream) => {
        if (err) return reject(err);
        let stdout = '';
        let stderr = '';
        const out = lineSplitter(onLine);
        const errOut = lineSplitter(onLine);
        stream.on('data', (d) => { const t = d.toString(); stdout += t; out.push(t); });
        stream.stderr.on('data', (d) => { const t = d.toString(); stderr += t; errOut.push(t); });
        stream.on('close', (code) => {
          out.flush(); errOut.flush();
          resolve({ code: code === null ? 1 : code, stdout, stderr });
        });
        stream.end(`${password}\n${stdin}`);
      });
    });
  }

  /** Runs `command` exactly as given (no sudo): used for the Windows domain controller over OpenSSH. */
  function raw(command, { stdin = '', onLine = null } = {}) {
    return new Promise((resolve, reject) => {
      conn.exec(command, (err, stream) => {
        if (err) return reject(err);
        let stdout = ''; let stderr = '';
        const out = lineSplitter(onLine); const errOut = lineSplitter(onLine);
        stream.on('data', (d) => { const t = d.toString(); stdout += t; out.push(t); });
        stream.stderr.on('data', (d) => { const t = d.toString(); stderr += t; errOut.push(t); });
        stream.on('close', (code) => { out.flush(); errOut.flush(); resolve({ code: code === null ? 1 : code, stdout, stderr }); });
        stream.end(stdin);
      });
    });
  }

  async function writeFile(path, content, mode = '0600') {
    const q = shellSingleQuote(path);
    const b64 = (Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')).toString('base64').replace(/(.{76})/g, '$1\n');
    const r = await sh(`mkdir -p "$(dirname ${q})" && base64 -d > ${q}.kf-tmp && chmod ${mode} ${q}.kf-tmp && mv -f ${q}.kf-tmp ${q}`, { stdin: `${b64}\n` });
    if (r.code !== 0) throw new Error(`Could not write ${path}: ${r.stderr || r.stdout}`);
  }

  /** Returns a Buffer, or null if the file does not exist. */
  async function readFile(path) {
    const q = shellSingleQuote(path);
    const r = await sh(`[ -f ${q} ] && base64 -w0 < ${q}`);
    if (r.code !== 0) return null;
    return Buffer.from(r.stdout.trim(), 'base64');
  }

  return { sh, raw, writeFile, readFile, credential };
}

/** Opens one SSH connection to the VM, runs fn(remote), and always closes it. */
async function withVm(vm, fn, opts) {
  const credential = await getCredential(vm.credentialRef);
  if (!credential) {
    const err = new Error(`No credential registered for "${vm.credentialRef}" — add it on the Vault page`);
    err.status = 400;
    throw err;
  }
  return sshClient.withConnection(vm, credential, (conn) => fn(makeRemote(conn, credential)), opts);
}

module.exports = { withVm, makeRemote };
