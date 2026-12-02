/**
 * Windows path test. There is no Windows box here, so the PowerShell the backend generates (chunked upload, runner with
 * .NET decryption, detached run + log polling, state readers) is executed with real PowerShell 7 (`pwsh`) on Linux, in place of the
 * WinRM hop. What this does NOT cover: the SOAP/NTLM layer (winrm-client), Register-ScheduledTask, icacls, and Windows-only cmdlets.
 * Needs pwsh on PATH or PWSH=/path/to/pwsh.   Run: node test/e2e-windows.cts
 */
process.env.CREDENTIAL_ENCRYPTION_KEY = require('crypto').randomBytes(32).toString('hex');
process.env.KF_WIN_BASE = '/tmp/kfwin';
process.env.KF_SCRIPT_DIR = require('path').join(__dirname, 'fixtures');
process.env.KF_TEST_ROOT = '/tmp/kfwin/testwin';
const assert = require('assert');
const { spawn, execSync } = require('child_process');
const PWSH = process.env.PWSH || 'pwsh';

const stub = (rel, exports) => { const p = require.resolve(rel); require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
stub('../src/services/cryptoVault', { getCredential: async () => ({ username: 'Administrator', authType: 'password', secret: 'winpw', passphrase: null }) });

const winrm = require('../src/install/winrm.ts');
const drivers = require('../src/install/drivers.ts');
const catalog = require('../src/install/catalog.ts');
const installer = require('../src/install/installer.ts');

let maxCmd = 0;
winrm.setExecutor((script) => new Promise((resolve) => {
  const cmd = winrm.bootstrap(script); // also enforces the WinRM command-size limit
  maxCmd = Math.max(maxCmd, cmd.length);
  const p = spawn(PWSH, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(cmd, 'utf16le').toString('base64')]);
  let out = ''; let err = '';
  p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
  p.on('close', () => resolve(winrm.parse(out || err)));
}));
Object.assign(drivers.winOptions, { startMode: 'process', pollMs: 400, exe: PWSH });

catalog.CATALOG.testwin = {
  label: 'Test Windows software', windowsOnly: true, fields: [], validate: () => [], build: () => { throw new Error('windows only'); },
  windows: {
    script: 'TestWin.ps1',
    fields: [{ key: 'mode', label: 'Mode', type: 'text', required: true }, { key: 'password', label: 'Password', type: 'password', required: true, secret: true }],
    validate: () => [],
    build: (v) => ({ config: { testwin: { mode: v.mode, password_env: 'KF_TEST_PASSWORD' } }, secrets: { KF_TEST_PASSWORD: v.password }, env: { KF_TEST_ROOT: process.env.KF_TEST_ROOT }, ports: [{ port: 8085, label: 'Test' }], accounts: [{ label: 'Test account', username: 'svc', secretEnv: 'KF_TEST_PASSWORD' }], files: [], args: [], winArgs: ['-ConfigPath', '@cfg'], version: '1.0', instances: ['main'] }),
  },
};

const project = { id: 'p1', autoApproveRisky: false, vms: [{ name: 'win1', ip: '10.1.1.1', port: 5986, credentialRef: 'c', os: 'windows' }] };
const SECRET = 'S3cretPassw0rd!';

(async () => {
  execSync('rm -rf /tmp/kfwin');
  // sanity: bootstrap/parse round trip, including awkward output
  const t = await winrm.makeWinRemote({ name: 'x', ip: '1.1.1.1' }, { authType: 'password', username: 'u', secret: 'p' }).ps('"héllo ✓ `"quoted`" \'single\'"; Write-Error "boom"; "after"');
  assert(t.code === 1 && t.stdout.includes('héllo ✓') && t.stdout.includes('boom'), JSON.stringify(t));
  const t2 = await winrm.makeWinRemote({ name: 'x', ip: '1.1.1.1' }, { authType: 'password', username: 'u', secret: 'p' }).ps('"héllo ✓ `"quoted`" \'single\'"; "after"');
  assert(t2.code === 0 && t2.stdout.includes('héllo ✓') && t2.stdout.includes('after'), JSON.stringify(t2));
  console.log('ok: WinRM bootstrap round trip keeps unicode/quotes, returns output printed before an error, and reports code 1');

  for (const mode of ['ok', 'fail']) {
    execSync('rm -rf /tmp/kfwin');
    console.log(`\n=== windows scenario: ${mode} ===`);
    const meta = await installer.prepare(project, 'win1', 'testwin', { mode, password: SECRET });
    assert.strictEqual(meta.os, 'windows'); assert.strictEqual(meta.state, 'prepared');
    const root = '/tmp/kfwin/testwin';
    // chunked upload produced an identical script, encrypted files exist and hold no clear text
    assert.strictEqual(execSync(`cat ${root}/script/TestWin.ps1`).toString(), require('fs').readFileSync(`${__dirname}/fixtures/TestWin.ps1`, 'utf8'));
    const enc = execSync(`cat ${root}/config/*.enc | strings | head -c 600`).toString();
    assert(!enc.includes(SECRET) && !enc.includes('testwin'), 'encrypted on the VM');
    assert(!execSync(`cat ${root}/meta.json`).toString().includes(SECRET));
    console.log('ok: 3+ chunk upload is byte-identical; config/values encrypted; meta has no secrets');

    const ev = [];
    const res = await installer.run(project, 'win1', 'testwin', (e) => ev.push(e));
    const logs = ev.filter((e) => e.type === 'log').map((e) => e.line).join('\n');
    console.log(`state=${res.state} message=${res.message}`);
    assert(!logs.includes(SECRET) && logs.includes('leaking secret on purpose: ****'), 'redaction in streamed log');
    assert(logs.includes('mode=' + mode), 'runner decrypted the config and the script saw it: ' + logs);
    assert(logs.includes('café ✓'), 'unicode survived the WinRM/log pipeline: ' + logs);
    assert(!require('fs').existsSync(`${root}/run/payload.json`), 'payload (key+env) deleted before the script ran');
    assert.strictEqual(execSync(`ls ${root}/run | wc -l`).toString().trim(), '0', 'decrypted temp config removed');
    const runner = JSON.parse(execSync(`cat ${root}/status/runner.json`).toString());
    if (mode === 'ok') {
      assert.strictEqual(res.state, 'completed'); assert.strictEqual(runner.exit_code, 0);
    } else {
      // With the AI service running, a low-confidence diagnosis pauses for
      // approval instead of failing outright; without it, the run just fails.
      // Both outcomes prove the vendor script's non-zero exit was propagated.
      assert(['failed', 'awaiting_approval'].includes(res.state), res.state);
      assert.strictEqual(runner.exit_code, 3);
      assert(/port 8085 is already in use/i.test(logs), logs);
      if (res.state === 'failed') assert(/port 8085 is already in use/i.test(res.message), res.message);
    }
    const info = await installer.details(project, 'win1', 'testwin', { reveal: true });
    assert.strictEqual(info.meta.state, res.state);
    assert.deepStrictEqual(info.config.testwin, { mode, password_env: 'KF_TEST_PASSWORD' });
    assert.strictEqual(info.accounts[0].password, SECRET);
    assert(info.steps.some((s) => s.step === 'read-config'), 'audit steps parsed');
    assert(info.history.some((h) => h.type === 'attempt_started'));
    assert(info.logTail.length > 0);
    const ov = await installer.overview(project, 'win1');
    assert(ov.some((o) => o.software === 'testwin' && o.meta.state === res.state));
    console.log('ok: run, redaction, payload/temp cleanup, exit code, details (decrypted + reveal), audit steps, history, overview');
  }

  // ---- Kerberos DC over WinRM (stub DC script, real runner, env-var token, BOM-prefixed status file)
  execSync('rm -rf /tmp/kfwin');
  const kerberos = require('../src/install/kerberos.ts');
  const kproj = { id: 'p1', vms: [{ name: 'dc01', ip: '10.2.2.2', port: 5986, credentialRef: 'c', os: 'windows' }], markModified() {}, async save() {},
    kerberos: { dcVm: 'dc01', workers: [], domain_fqdn: 'corp.example.com', netbios_name: 'CORP', baseUrl: 'http://10.0.0.5:5000', dc: {} } };
  const kev = [];
  const kres = await kerberos.runDc(kproj, (e) => kev.push(e));
  const klog = kev.filter((e) => e.type === 'log').map((e) => e.line).join('\n');
  assert(klog.includes('config=http://10.0.0.5:5000/api/kerberos/config?project=p1') && klog.includes('ready=http://10.0.0.5:5000/api/kerberos/worker-ready?project=p1'), klog);
  assert(klog.includes('state=/tmp/kfwin/kerberos-dc'), klog);
  assert(!klog.includes(kerberos.tokenFor('p1')) && klog.includes('token echo (must be masked by the backend): ****'), 'DC token must be masked');
  assert.strictEqual(kres.state, 'waiting_for_reboot'); assert.strictEqual(kproj.kerberos.dc.state, 'waiting_for_reboot');
  console.log('ok: Kerberos DC script uploaded + run via WinRM runner, token passed via env (masked in logs), BOM status file -> waiting_for_reboot');
  await assert.rejects(() => kerberos.runDc({ ...kproj, vms: [{ ...kproj.vms[0], os: 'linux' }] }, () => {}), /must be a Windows VM/);

  console.log(`\nlargest WinRM command line: ${maxCmd} chars (limit ~8191)`);
  assert(maxCmd < 7500);
  execSync('rm -rf /tmp/kfwin');
  console.log('WINDOWS PATH TESTS PASSED'); process.exit(0);
})().catch((e) => { console.error('\nWINDOWS TEST FAILED:', e); process.exit(1); });
