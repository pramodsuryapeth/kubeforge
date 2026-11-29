/**
 * End-to-end test of the install pipeline WITHOUT real VMs:
 *   - a fake SSH server (ssh2 Server) executes the commands the backend sends, locally, behind a `sudo` shim
 *   - the vault is stubbed (no MongoDB needed)
 *   - the real AI service must be running on AI_SERVICE_URL (default http://localhost:8000)
 *   - a stand-in vendor script exercises the real kf-run.sh runner, encrypted config, VM store and AI fix loop
 * Run:  node test/e2e-install.js     (needs write access to /opt/kubeforge and /tmp)
 */
process.env.CREDENTIAL_ENCRYPTION_KEY = process.env.CREDENTIAL_ENCRYPTION_KEY || require('crypto').randomBytes(32).toString('hex');
process.env.KF_SCRIPT_DIR = require('path').join(__dirname, 'fixtures');
const fs = require('fs');
const path = require('path');
const { spawn, execSync } = require('child_process');
const assert = require('assert');
const { Server, utils } = require('ssh2');

// ---- stub the vault before anything requires it
const vaultPath = require.resolve('../src/services/cryptoVault');
require.cache[vaultPath] = { id: vaultPath, filename: vaultPath, loaded: true, exports: { getCredential: async () => ({ username: 'tester', authType: 'password', secret: 'testpw', passphrase: null }) } };

const hostKey = utils.generateKeyPairSync('ed25519').private;
const env = { ...process.env, PATH: `${path.join(__dirname, 'fakebin')}:${process.env.PATH}` };
const server = new Server({ hostKeys: [hostKey] }, (client) => {
  client.on('authentication', (ctx) => (ctx.method === 'password' && ctx.password === 'testpw' ? ctx.accept() : ctx.reject()));
  client.on('ready', () => client.on('session', (accept) => {
    const session = accept();
    session.on('exec', (acceptExec, rejectExec, info) => {
      const stream = acceptExec();
      const p = spawn('bash', ['-c', info.command], { env });
      stream.pipe(p.stdin).on('error', () => {});
      p.stdout.on('data', (d) => stream.write(d));
      p.stderr.on('data', (d) => stream.stderr.write(d));
      p.on('close', (code) => { stream.exit(code === null ? 1 : code); stream.end(); });
    });
  }));
});

// The real AI service classifies the disk-cleanup fix as medium (auto-apply).
// Force the high-risk branch for this scenario so the approval flow is covered.
const aiClient = require('../src/services/aiClient');
const realDiagnose = aiClient.diagnose;
aiClient.diagnose = async (payload) => {
  const result = await realDiagnose(payload);
  if (/insufficient free space|insufficient storage/i.test(JSON.stringify(payload))) return { ...result, risk_level: 'high' };
  return result;
};

const catalog = require('../src/install/catalog');
const installer = require('../src/install/installer');
const store = require('../src/install/store');
const { withVm } = require('../src/install/remote');

// stand-in software with the same shape as the real catalog entries
catalog.CATALOG.testsoft = {
  label: 'Test software', script: 'TestInstall.sh', configArg: 'positional',
  fields: [{ key: 'mode', label: 'Mode', type: 'text', required: true }, { key: 'password', label: 'Password', type: 'password', required: true, secret: true }],
  validate: () => [],
  build: (v) => ({ config: { testsoft: { mode: v.mode, password_env: 'KF_TEST_PASSWORD' } }, secrets: { KF_TEST_PASSWORD: v.password }, env: {}, ports: [{ port: 8085, label: 'Test' }], accounts: [{ label: 'Test account', username: 'svc', secretEnv: 'KF_TEST_PASSWORD' }], files: [], args: [], version: '1.0', instances: ['main'] }),
};

const log = (m) => console.log(m);
const events = (arr) => (e) => arr.push(e);

async function scenario(project, mode, expectState, expectFn) {
  execSync(`rm -rf /opt/kubeforge/testsoft /tmp/kf-e2e-marker-*`);
  log(`\n=== scenario: ${mode} ===`);
  await installer.prepare(project, 'vm1', 'testsoft', { mode, password: 'S3cretPassw0rd!' });
  const ev = [];
  const res = await installer.run(project, 'vm1', 'testsoft', events(ev));
  log(`state=${res.state}  message=${res.message}`);
  assert.strictEqual(res.state, expectState);
  await expectFn(ev, res);
  return ev;
}

(async () => {
  // Regression: an older catalog version passed a guaranteed-failing dummy callback
  // (-BackendStatusEndpoint http://127.0.0.1:9/kubeforge-unused -ApiToken unused) to the
  // Windows Docker script. The runner generated from current code must never contain it.
  const dockerWinArgs = catalog.CATALOG.docker.windows.winArgs;
  assert(!JSON.stringify(dockerWinArgs).includes('BackendStatusEndpoint'), 'Docker runner must not pass a backend callback');
  assert(!JSON.stringify(dockerWinArgs).includes('127.0.0.1:9'), 'Docker runner must not pass the old dummy endpoint');
  log('ok: Windows Docker runner has no stale backend callback argument');

  // Regression: Microsoft's installer registers its reboot bootstrap with an
  // AtLogOn trigger and no explicit principal. Under KubeForge's SYSTEM task
  // that fails with 0x80070534. The shipped wrapper must patch it before use.
  const dockerScript = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'windows', 'DockerInstallation.ps1'), 'utf8');
  assert(dockerScript.includes('function Repair-DockerBootstrap'), 'Docker wrapper must patch the Microsoft bootstrap');
  assert(dockerScript.includes('New-ScheduledTaskTrigger -AtStartup'), 'Docker wrapper must replace the AtLogOn trigger');
  assert(dockerScript.includes("New-ScheduledTaskPrincipal -UserId ''SYSTEM''"), 'Docker wrapper must set an explicit SYSTEM principal');
  assert(dockerScript.includes('Repair-DockerBootstrap -Path $dockerScript'), 'Docker wrapper must apply the patch after download');
  log('ok: Windows Docker wrapper patches the SYSTEM bootstrap task');

  // Regression: the operator-facing manual runner needs a plaintext copy of the
  // non-secret Docker worker config; only the encrypted copy existed before.
  const installerSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'install', 'installer.js'), 'utf8');
  assert(installerSource.includes("'config/worker-config.json'"), 'Installer must write manual worker-config.json for Docker');
  assert(installerSource.includes("'config.json'"), 'Installer must write docker/config.json for the manual command');
  log('ok: Windows Docker manual worker config is written');

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const project = { id: 'p1', autoApproveRisky: false, vms: [{ name: 'vm1', ip: '127.0.0.1', port, credentialRef: 'c' }] };

  // 0. encrypted files really are encrypted, secrets never on disk in clear
  // A previous interrupted run can leave a partially written runner behind;
  // start from a clean VM store so this scenario is deterministic.
  execSync('rm -rf /opt/kubeforge/testsoft /tmp/kf-e2e-marker-*');
  await installer.prepare(project, 'vm1', 'testsoft', { mode: 'ok', password: 'S3cretPassw0rd!' });
  const onDisk = execSync('cat /opt/kubeforge/testsoft/config/*.enc | strings | head -c 400').toString();
  assert(!onDisk.includes('S3cretPassw0rd') && !onDisk.includes('testsoft'), 'config files must be encrypted');
  assert(execSync('cat /opt/kubeforge/testsoft/meta.json').toString().indexOf('S3cretPassw0rd') < 0, 'meta.json must not hold secrets');
  log('ok: config + values are encrypted on the VM, meta.json has no secrets');

  // 1. clean success
  await scenario(project, 'ok', 'completed', async (ev) => {
    const logs = ev.filter((e) => e.type === 'log').map((e) => e.line).join('\n');
    assert(!logs.includes('S3cretPassw0rd'), 'secrets must be redacted from streamed logs');
    assert(logs.includes('leaking secret on purpose: ****'), 'redaction should have replaced the secret');
    assert(logs.includes('host user=tester host password leak: ****'), 'the host login reaches the script as KF_HOST_USER/KF_HOST_PASSWORD and the password is masked: ' + logs);
    assert(!logs.includes('testpw'), 'host password must not appear in the streamed log');
    const info = await installer.details(project, 'vm1', 'testsoft', { reveal: true });
    assert.strictEqual(info.meta.state, 'completed');
    assert.strictEqual(info.runner.exit_code, 0);
    assert.deepStrictEqual(info.config.testsoft, { mode: 'ok', password_env: 'KF_TEST_PASSWORD' });
    assert.strictEqual(info.accounts[0].password, 'S3cretPassw0rd!');
    const masked = await installer.details(project, 'vm1', 'testsoft', {});
    assert.strictEqual(masked.accounts[0].password, null);
    assert(info.steps.some((s) => s.step === 'install' && s.status === 'ok'), 'steps parsed from the script audit');
    assert(info.history.some((h) => h.type === 'completed'));
    assert(/^sudo bash \/opt\/kubeforge\/testsoft\/script\/TestInstall\.sh <decrypted config>$/.test(info.meta.command), 'one executed command recorded: ' + info.meta.command);
    log('ok: completed, redaction works, decrypted view + reveal work, steps/history recorded on the VM');
  });

  // 2. transient failure -> AI picks fix -> auto-applied (low risk) -> rerun succeeds
  await scenario(project, 'transient', 'completed', async () => {
    const info = await installer.details(project, 'vm1', 'testsoft', {});
    const types = info.history.map((h) => h.type);
    assert(types.includes('attempt_failed') && types.includes('diagnosis') && types.includes('fix_applied') && types.at(-1) === 'completed', `history: ${types}`);
    assert.strictEqual(info.meta.attempts, 2);
    // The exact command KubeForge AI ran is kept on the VM and in the saved detail,
    // so the host drawer can show it instead of only "AI fix applied".
    assert(info.solution?.fix?.commands?.length > 0, 'solution.json must record the applied fix');
    assert(info.solution.fix.commands.some((c) => c.command), 'solution.json must include the exact command');
    const fixHistory = info.history.find((h) => h.type === 'fix_applied');
    assert(fixHistory?.commands?.some((c) => (typeof c === 'string' ? c : c?.command)), 'fix history must include the exact command');
    log(`ok: failure -> diagnosis -> fix -> rerun -> completed (history: ${types.join(' > ')})`);
  });

  // 3. high-risk fix waits for approval, then approve -> fix -> rerun succeeds
  await scenario(project, 'disk', 'awaiting_approval', async () => {
    const info = await installer.details(project, 'vm1', 'testsoft', {});
    assert(info.meta.pendingFix && info.meta.pendingFix.diagnosis.matched_id === 'inst-insufficient-disk');
    const ev = [];
    const res = await installer.run(project, 'vm1', 'testsoft', events(ev), { approve: true });
    log(`after approve: state=${res.state}`);
    assert.strictEqual(res.state, 'completed');
    const after = await installer.details(project, 'vm1', 'testsoft', {});
    assert.strictEqual(after.meta.pendingFix, null);
    log('ok: RISKY fix paused for approval, approval applied it and the rerun completed');
  });

  // 4. no automated fix -> failed with a manual-action note
  await scenario(project, 'manual', 'failed', async (ev, res) => {
    assert(/manual action/i.test(res.message), res.message);
    log('ok: unfixable error stops with a manual-action message');
  });

  // 5. overview lists what is installed + listening ports check
  const ov = await installer.overview(project, 'vm1');
  assert(ov.some((o) => o.software === 'testsoft' && o.meta.state === 'failed'));
  log('\nok: overview lists installations from the VM');

  // 6. a saved "running" state needs an explicit restart, and the restart is recorded on the VM
  execSync('rm -rf /opt/kubeforge/testsoft /tmp/kf-e2e-marker-*');
  await installer.prepare(project, 'vm1', 'testsoft', { mode: 'ok', password: 'S3cretPassw0rd!' });
  await withVm(project.vms[0], async (r) => {
    const info = await store.readInstallation(r, 'testsoft');
    info.meta.state = 'running';
    await store.writeMeta(r, 'testsoft', info.meta);
  });
  let staleRefused = false;
  try { await installer.run(project, 'vm1', 'testsoft', () => {}); } catch (e) { staleRefused = e.status === 409; }
  assert(staleRefused, 'a stalled running install must require an explicit restart');
  const restartEvents = [];
  const restartResult = await installer.run(project, 'vm1', 'testsoft', events(restartEvents), { restart: true });
  assert.strictEqual(restartResult.state, 'completed');
  const restarted = await installer.details(project, 'vm1', 'testsoft', {});
  assert(restarted.history.some((h) => h.type === 'restarted'), 'restart must be recorded on the VM');
  log('ok: stalled running install needs explicit Re-run; restart is recorded and completes');

  execSync('rm -rf /opt/kubeforge/testsoft /tmp/kf-e2e-marker-*');
  server.close();
  log('\nALL E2E SCENARIOS PASSED');
  process.exit(0);
})().catch((e) => { console.error('\nE2E FAILED:', e); try { server.close(); } catch {} process.exit(1); });
