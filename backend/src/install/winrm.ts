import mod_16 from 'winrm-client';
import mod_17 from '../services/cryptoVault.ts';
import fs from 'fs';
import tls from 'tls';
import https from 'https';
const { runPowershell } = mod_16;
const { getCredential } = mod_17;

const MAX_BOOTSTRAP = 7400;   // keep the whole command line below cmd.exe's 8191 limit
const CHUNK = 3000;           // raw bytes per upload call

let executor: any = null;          // tests replace this to run the generated PowerShell locally
function setExecutor(fn: any) { executor = fn; }

const psq = (s: any) => `'${String(s).replace(/'/g, "''")}'`; // PowerShell single-quoted literal

function wrapScript(script: any) {
  // output is accumulated as it is produced, so a failure part-way still returns everything printed before it
  return `$ErrorActionPreference='Stop';$kfCode=0;$kfOut=''
try { & { ${script}
} *>&1 | ForEach-Object { $kfOut += ($_ | Out-String) } } catch { $kfOut += ($_ | Out-String); $kfCode=1 }
'KFOUT:' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$kfOut))
'KFCODE:' + $kfCode`;
}

function bootstrap(script: any) {
  const b64 = Buffer.from(wrapScript(script), 'utf8').toString('base64');
  const cmd = `Invoke-Expression ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')))`;
  if (cmd.length > MAX_BOOTSTRAP) throw new Error(`Internal error: PowerShell snippet too large for one WinRM call (${cmd.length} chars)`);
  return cmd;
}

function parse(raw: any) {
  const text = String(raw || '');
  const out = /KFOUT:([A-Za-z0-9+/=]*)/.exec(text);
  const code = /KFCODE:(\d+)/.exec(text);
  if (!out || !code) return { code: 1, stdout: text.trim() || 'No output from WinRM (is PowerShell reachable?)', protocolError: true };
  return { code: Number(code[1] || '0'), stdout: Buffer.from(out[1] || '', 'base64').toString('utf8') };
}

function makeWinRemote(vm: any, credential: any) {
  if (!['password', 'windows-password'].includes(credential.authType)) {
    const e = new Error(`Windows VM "${vm.name}" needs a password or Windows Vault credential (WinRM does not use SSH keys)`);
    e.status = 400;
    throw e;
  }
  // Local account names go through NTLM as ".\\user"; DOMAIN\\user and user@domain
  // pass through unchanged. A Windows Vault credential supplies the domain, so
  // the user only types a plain username in both the Vault and the host table.
  const username = /[\\@]/.test(credential.username)
    ? credential.username
    : credential.domain
      ? `${credential.domain}\\${credential.username}`
      : `.\\${credential.username}`;
  // Secure default. WinRM TLS verification is on. Opt out explicitly for self-signed
  // labs (winrmVerifyTls:false). If winrmCertFingerprint (SHA-256) is set, the
  // pin is enforced INSIDE the real TLS handshake on a per-request agent.
  const verifyTls = vm.winrmVerifyTls !== false;
  const pinned = normaliseWinrmFingerprint(vm.winrmCertFingerprint || '');
  const conn = {
    host: vm.ip,
    port: vm.port || (vm.winrmHttps === false ? 5985 : 5986),
    https: vm.winrmHttps !== false,
    verifyTls,
    username,
    password: credential.secret,
    winrmVerifyTls: verifyTls,
    winrmCertFingerprint: pinned,
    winrmTlsServerName: vm.winrmTlsServerName || vm.ip,
    winrmCaPath: vm.winrmCaPath || '',
  };

  /** Runs a PowerShell snippet; resolves { code, stdout }. code 1 = the snippet threw. */
  async function ps(script: any) {
    if (executor) return executor(script, conn);
    // Per-request agent: pin + custom CA are applied to THIS handshake only,
    // never to Node's process-wide global agent.
    const agent = conn.https ? makePinnedAgent(conn) : undefined;
    try {
      const raw = await runPowershell(bootstrap(script), conn.host, conn.username, conn.password, conn.port, conn.https, conn.verifyTls, agent);
      return parse(raw);
    } finally {
      if (agent) agent.destroy();
    }
  }

  async function writeFile(path: any, content: any) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const total = Math.max(1, Math.ceil(buf.length / CHUNK));
    for (let i = 0; i < total; i += 1) {
      const part = buf.subarray(i * CHUNK, (i + 1) * CHUNK).toString('base64');
      const r = await ps(`$p=${psq(path)};$d=[Convert]::FromBase64String(${psq(part)})
[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($p)) | Out-Null
$fs=[IO.File]::Open($p,${psq(i === 0 ? 'Create' : 'Append')});try{$fs.Write($d,0,$d.Length)}finally{$fs.Close()}`);
      if (r.code !== 0) throw new Error(`Could not write ${path}: ${r.stdout}`);
    }
  }

  async function readFile(path: any) {
    const r = await ps(`$p=${psq(path)};if(Test-Path -LiteralPath $p -PathType Leaf){[Convert]::ToBase64String([IO.File]::ReadAllBytes($p))}`);
    if (r.code !== 0) throw new Error(`Could not read ${path}: ${r.stdout}`);
    const t = r.stdout.trim();
    return t ? Buffer.from(t, 'base64') : null;
  }

  return { ps, writeFile, readFile, conn, credential };
}

function normaliseWinrmFingerprint(value: any) {
  return String(value || '').trim().replace(/^SHA256:/i, '').replace(/[^a-fA-F0-9]/g, '').toLowerCase();
}

function readWinrmCustomCa(caPath: string): string[] {
  if (!caPath) return [];
  try {
    return [fs.readFileSync(caPath, 'utf8')];
  } catch (err) {
    throw new Error(`Could not read WinRM CA at ${caPath}: ${(err as Error).message}`);
  }
}

// Kept for API compatibility. No longer mutates Node's process-wide global agent;
// CA material is supplied per-request via makePinnedAgent instead.
function applyWinrmCustomCa(_caPath: string) { /* intentional no-op */ }

function makePinnedAgent(conn: any): https.Agent {
  const want = normaliseWinrmFingerprint(conn.winrmCertFingerprint || '');
  const ca = readWinrmCustomCa(conn.winrmCaPath || '');
  const verifyTls = conn.verifyTls !== false;
  return new https.Agent({
    keepAlive: true,
    maxSockets: 1,
    // Pinning NEVER disables normal verification; verifyTls=false only when
    // explicitly opted out for self-signed labs and no pin is configured.
    rejectUnauthorized: want ? true : verifyTls,
    ...(ca.length ? { ca } : {}),
    servername: conn.winrmTlsServerName || conn.host,
    checkServerIdentity(hostname: string, cert: tls.PeerCertificate): Error | undefined {
      const base = tls.checkServerIdentity(hostname, cert);
      // If TLS itself rejected, propagate. Pinning is checked inside this handshake.
      if (base) return base;
      if (!want) return undefined;
      const raw = String((cert as { fingerprint256?: string }).fingerprint256 || '').replace(/[^a-fA-F0-9]/g, '').toLowerCase();
      if (!raw) return new Error('WinRM TLS certificate has no SHA-256 fingerprint');
      if (raw !== want) return new Error(`WinRM TLS certificate pin mismatch for ${conn.host}: wanted ${want}, got ${raw}`);
      return undefined;
    },
  });
}

async function verifyWinrmCertificatePin(conn: any) {
  if (!conn.https) return;
  const want = normaliseWinrmFingerprint(conn.winrmCertFingerprint);
  if (!want) return;
  await new Promise((resolve, reject) => {
    const socket = tls.connect({
      host: conn.host,
      port: conn.port,
      servername: conn.winrmTlsServerName || conn.host,
      rejectUnauthorized: false, // we verify the exact pinned certificate ourselves
    }, () => {
      try {
        const cert: any = socket.getPeerCertificate();
        const raw = String(cert.fingerprint256 || '').replace(/[^a-fA-F0-9]/g, '').toLowerCase();
        socket.end();
        if (!raw) return reject(new Error('WinRM TLS certificate has no fingerprint'));
        if (raw !== want) return reject(new Error(`WinRM TLS certificate pin mismatch for ${conn.host}: wanted ${want}, got ${raw}`));
        return resolve(true);
      } catch (err) { return reject(err); }
    });
    socket.on('error', reject);
    socket.setTimeout(5000, () => { socket.destroy(new Error('WinRM TLS pin check timed out')); });
  });
}

async function withWinVm(vm: any, fn: any) {
  const credential = await getCredential(vm.credentialRef);
  if (!credential) {
    const e = new Error(`No credential registered for "${vm.credentialRef}": add it on the Vault page`);
    e.status = 400;
    throw e;
  }
  return fn(makeWinRemote(vm, credential));
}

export default { withWinVm, makeWinRemote, setExecutor, psq, bootstrap, parse, wrapScript, verifyWinrmCertificatePin, normaliseWinrmFingerprint, applyWinrmCustomCa };

export { withWinVm };
export { makeWinRemote };
export { setExecutor };
export { psq };
export { bootstrap };
export { parse };
export { wrapScript };
export { verifyWinrmCertificatePin };
export { normaliseWinrmFingerprint };
export { applyWinrmCustomCa };
