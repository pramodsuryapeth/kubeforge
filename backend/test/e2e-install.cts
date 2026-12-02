/**
 * End-to-end test of the install pipeline WITHOUT real VMs:
 *   - a fake SSH server (ssh2 Server) executes the commands the backend sends, locally, behind a `sudo` shim
 *   - the vault is stubbed (no MongoDB needed)
 *   - the real AI service must be running on AI_SERVICE_URL (default http://localhost:8000)
 *   - a stand-in vendor script exercises the real kf-run.sh runner, encrypted config, VM store and AI fix loop
 * Run:  node test/e2e-install.cts     (needs write access to /opt/kubeforge and /tmp)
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
const aiClient = require('../src/services/aiClient.ts');
const realDiagnose = aiClient.diagnose;
aiClient.diagnose = async (payload) => {
  // This scenario models an external-only manual case. Keep its classification
  // deterministic so the test never depends on a local-model mood swing.
  if (/insufficient CPU/i.test(JSON.stringify(payload))) {
    return {
      root_cause: 'The VM does not meet the minimum vCPU requirement',
      explanation: 'Matched knowledge base entry "Node does not meet the minimum CPU requirement"',
      remediation_plan: [{ action: 'manual_review', description: 'Resize the VM to meet the minimum vCPU requirement before proceeding', command: null }],
      confidence: 0.84,
      risk_level: 'high',
      matched_knowledge: ['Node does not meet the minimum CPU requirement'],
      matched_ids: ['insufficient-cpu'],
      matched_id: 'insufficient-cpu',
      planner: 'retrieval', planner_note: '', abstained: false, case_matches: [],
    };
  }
  // A manual-review note with a deterministic KubeForge playbook. No command
  // comes from AI; the exact systemctl step is supplied by the backend.
  if (/rke2-server service failed/i.test(JSON.stringify(payload))) {
    return {
      root_cause: 'The RKE2 service failed to start',
      explanation: 'Matched knowledge base entry "RKE2 service not running"',
      remediation_plan: [{ action: 'manual_review', description: 'Restart the RKE2 service', command: null }],
      confidence: 0.51,
      risk_level: 'low',
      matched_knowledge: ['RKE2 service not running'],
      matched_ids: ['rke2-service-not-running'],
      matched_id: 'rke2-service-not-running',
      planner: 'retrieval', planner_note: '', abstained: false, case_matches: [],
    };
  }
  const result = await realDiagnose(payload);
  if (/insufficient free space|insufficient storage/i.test(JSON.stringify(payload))) return { ...result, risk_level: 'high' };
  return result;
};

const catalog = require('../src/install/catalog.ts');

// The real portHolders module is exercised by port-holders.test.cts. Here we
// stub only its two remote calls so the E2E can simulate a holder without
// killing a real process on the test machine.
const portHoldersPath = require.resolve('../src/install/portHolders');
const realPortHolders = require(portHoldersPath);
const holderMarker = '/tmp/kf-e2e-port-holder';
const fakeHolder = {
  port: 8085, pid: 4242, name: 'old-service', user: 'tester',
  command: '/usr/bin/old-service --listen 8085', os: 'linux', protected: false, protectedReason: null,
  commands: ['kill -TERM 4242', 'kill -KILL 4242 (only if still alive after a short wait)'],
};
require.cache[portHoldersPath] = {
  id: portHoldersPath, filename: portHoldersPath, loaded: true,
  exports: {
    ...realPortHolders,
    inspect: async (_driver, _r, vm, ports) => fs.existsSync(holderMarker)
      ? [{ ...fakeHolder, port: Number(ports?.[0]) || 8085, os: vm.os || 'linux' }]
      : [],
    stop: async (_driver, _r, _vm, holders) => {
      fs.rmSync(holderMarker, { force: true });
      return holders.map((h) => ({
        ...h, success: true,
        commands: [
          { command: `kill -TERM ${h.pid}`, exitCode: 0, success: true, stdout: '' },
          { command: `kill -KILL ${h.pid}`, exitCode: 0, success: true, stdout: '' },
        ],
      }));
    },
  },
};
const installer = require('../src/install/installer.ts');
const store = require('../src/install/store.ts');
const { withVm } = require('../src/install/remote.ts');

// stand-in software with the same shape as the real catalog entries
catalog.CATALOG.testsoft = {
  label: 'Test software', script: 'TestInstall.sh', configArg: 'positional',
  fields: [
    { key: 'mode', label: 'Mode', type: 'text', required: true },
    { key: 'password', label: 'Password', type: 'password', required: true, secret: true },
    { key: 'port', label: 'Listen port', type: 'number', required: true, default: 8085, min: 1024, max: 65535 },
  ],
  validate: () => [],
  build: (v) => ({ config: { testsoft: { mode: v.mode, port: v.port, password_env: 'KF_TEST_PASSWORD' } }, secrets: { KF_TEST_PASSWORD: v.password }, env: {}, ports: [{ port: v.port, label: 'Test' }], accounts: [{ label: 'Test account', username: 'svc', secretEnv: 'KF_TEST_PASSWORD' }], files: [], args: [], version: '1.0', instances: ['main'] }),
};

const log = (m) => console.log(m);
const events = (arr) => (e) => arr.push(e);

async function scenario(project, mode, expectState, expectFn, { keepHolder = false } = {}) {
  execSync(`rm -rf /opt/kubeforge/testsoft /tmp/kf-e2e-marker-*${keepHolder ? '' : ` ${holderMarker}`}`);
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

  // Both NGINX installers must stop with the same explicit signal when the
  // host already has NGINX; otherwise AI only sees the later port conflict.
  for (const [name, rel, marker] of [
    ['Linux', 'linux/NginxInstallation.sh', 'audit nginx_already_installed'],
    ['Windows', 'windows/NginxInstallation.ps1', "Write-Audit 'nginx_already_installed'"],
  ]) {
    const text = fs.readFileSync(path.join(__dirname, '..', 'scripts', rel), 'utf8');
    assert(text.includes('KF_ALREADY_INSTALLED'), `${name} NGINX installer must emit the already-installed stop signal`);
    assert(text.includes(marker), `${name} NGINX installer must audit the already-installed stop`);
  }
  log('ok: both NGINX installers stop explicitly when NGINX is already present');

  // The port prompt must describe NGINX's nested site fields on both operating
  // systems, without re-sending the index content or any other saved value.
  for (const os of ['linux', 'windows']) {
    const values = catalog.normalize('nginx', {}, os);
    const fields = catalog.portFields('nginx', os, values);
    assert.deepStrictEqual(fields.map((f) => f.key), ['instances[0].listen_port']);
    const applied = catalog.applyPortValues('nginx', os, values, { 'instances[0].listen_port': 18085 });
    assert.strictEqual(applied.values.instances[0].listen_port, 18085);
    assert.strictEqual(applied.changed[0].from, 8085);
    await assert.rejects(async () => catalog.applyPortValues('nginx', os, values, { 'settings.password': 'nope' }), /Unknown port field/);
  }
  log('ok: NGINX site ports are patchable on Linux and Windows through explicit paths');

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
    assert.deepStrictEqual(info.config.testsoft, { mode: 'ok', port: 8085, password_env: 'KF_TEST_PASSWORD' });
    assert.strictEqual(info.accounts[0].password, 'S3cretPassw0rd!');
    const masked = await installer.details(project, 'vm1', 'testsoft', {});
    assert.strictEqual(masked.accounts[0].password, null);
    assert(info.steps.some((s) => s.step === 'install' && s.status === 'ok'), 'steps parsed from the script audit');
    assert(info.history.some((h) => h.type === 'completed'));
    assert(/^sudo bash \/opt\/kubeforge\/testsoft\/script\/TestInstall\.sh <decrypted config>$/.test(info.meta.command), 'one executed command recorded: ' + info.meta.command);
    assert(!fs.existsSync('/opt/kubeforge/testsoft/script'), 'script directory removed from the VM after success');
    assert(fs.existsSync('/opt/kubeforge/testsoft/meta.json'), 'state JSON kept for the host drawer');
    log('ok: completed, redaction works, decrypted view + reveal work, steps/history recorded on the VM, install script removed');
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

  // 4. manual-review case -> deterministic no-command prompt -> confirm -> verify
  await scenario(project, 'manual', 'failed', async (ev, res) => {
    assert(/manual action/i.test(res.message), res.message);
    assert.strictEqual(res.portPrompt, null, 'an external change must not show the port prompt');
    assert(res.manualPrompt, 'external manual prompt missing');
    assert.strictEqual(res.manualPrompt.external, true);
    assert.deepEqual(res.manualPrompt.commands, [], 'the client is never given a command to run');
    assert(res.manualPrompt.inspection.length > 0, 'KubeForge must collect inspection evidence itself');

    await assert.rejects(() => installer.acknowledgeManual(project, 'vm1', 'testsoft', { confirmed: false }), /Explicit confirmation/);
    const acked = await installer.acknowledgeManual(project, 'vm1', 'testsoft', { confirmed: true });
    assert.strictEqual(acked.state, 'prepared');
    assert.strictEqual(acked.manualPrompt, null);
    const after = await installer.details(project, 'vm1', 'testsoft', {});
    assert(after.history.some((h) => h.type === 'manual_action_confirmed'), 'confirmation must be recorded on the VM');
    const rerun = await installer.run(project, 'vm1', 'testsoft', () => {});
    assert.strictEqual(rerun.state, 'completed', rerun.message);
    log('ok: manual-review case uses a no-command confirmation and KubeForge re-verifies automatically');
  });

  // 4b. a manual note with a deterministic playbook pauses for one explicit
  // approval and then executes exactly the backend-supplied command.
  await scenario(project, 'playbook', 'awaiting_approval', async (ev, res) => {
    const expected = 'systemctl restart rke2-server rke2-agent';
    assert.match(res.message, /approval/i, res.message);
    const pending = await installer.details(project, 'vm1', 'testsoft', {});
    assert.deepStrictEqual(pending.meta.pendingFix.commands, [expected]);
    assert.deepStrictEqual(pending.meta.manualPrompt.commands, [expected]);
    assert.strictEqual(pending.solution.commands[0], expected);
    assert.strictEqual(pending.solution.manualPrompt.destructive, false);
    assert(!pending.history.some((h) => h.type === 'fix_applied'), 'no command may run before approval');

    const approved = await installer.run(project, 'vm1', 'testsoft', () => {}, { approve: true });
    assert.strictEqual(approved.state, 'completed', approved.message);
    const after = await installer.details(project, 'vm1', 'testsoft', {});
    const applied = after.history.find((h) => h.type === 'fix_applied');
    assert(applied?.commands?.includes(expected), 'exact approved command must be recorded on the VM');
    assert(after.solution.fix.commands.some((c) => c.command === expected), 'solution.json must show the exact command KubeForge ran');
    log('ok: deterministic playbook waits for approval, then one click runs and records the exact command');
  });

  // 5. an explicit "already installed" stop is terminal: no AI loop, no fix.
  await scenario(project, 'installed', 'failed', async (ev, res) => {
    assert.strictEqual(res.alreadyInstalled, true);
    assert(/already installed\/present/i.test(res.message), res.message);
    assert(!ev.some((e) => e.type === 'step' && /diagnos|investigat|applying|fix/i.test(e.message)), 'AI must not run for an existing installation: ' + JSON.stringify(ev));
    const info = await installer.details(project, 'vm1', 'testsoft', {});
    const types = info.history.map((h) => h.type);
    assert(types.includes('already_installed'), `history: ${types}`);
    assert(!types.includes('diagnosis') && !types.includes('fix_applied'), `history: ${types}`);
    log('ok: already-installed stop ends immediately with the script explanation, no AI fix');
  });

  // 6. no installation + busy port -> KubeForge asks for a port OR a confirmed takeover
  fs.writeFileSync(holderMarker, '');
  await scenario(project, 'port', 'failed', async (ev, res) => {
    assert(res.portPrompt, `port prompt missing: ${JSON.stringify(res)}`);
    assert(/free port|port decision/i.test(res.portPrompt.message), res.portPrompt.message);
    assert(/stop the exact process/i.test(res.portPrompt.message), res.portPrompt.message);
    assert.strictEqual(res.portPrompt.fields.length, 1);
    assert.strictEqual(res.portPrompt.fields[0].key, 'port');
    assert.strictEqual(res.portPrompt.fields[0].value, 8085);
    assert.strictEqual(res.portPrompt.holders.length, 1);
    assert.strictEqual(res.portPrompt.holders[0].pid, 4242);
    assert.strictEqual(res.portPrompt.holders[0].protected, false);
    const failed = await installer.details(project, 'vm1', 'testsoft', {});
    assert.strictEqual(failed.meta.portPrompt.fields[0].key, 'port');
    assert(!failed.history.some((h) => h.type === 'fix_applied'), 'KubeForge must not stop a process or change the port by itself');

    // Only known fields may be patched, and the user must actually choose a different port.
    await assert.rejects(() => installer.retryPorts(project, 'vm1', 'testsoft', { password: 'nope' }), /Unknown port field/);
    await assert.rejects(() => installer.retryPorts(project, 'vm1', 'testsoft', { port: 8085 }), /different port/);

    const retried = await installer.retryPorts(project, 'vm1', 'testsoft', { port: 18085 });
    assert.strictEqual(retried.state, 'prepared');
    assert.strictEqual(retried.portPrompt, null, 'the prompt must be cleared once a port is chosen');
    assert.strictEqual(retried.portsChanged[0].to, 18085);
    const second = await installer.run(project, 'vm1', 'testsoft', () => {});
    assert.strictEqual(second.state, 'completed', second.message);
    const done = await installer.details(project, 'vm1', 'testsoft', {});
    assert.strictEqual(done.values.port, 18085);
    assert.strictEqual(done.meta.portPrompt, null);
    assert(done.history.some((h) => h.type === 'prepared' && /New port chosen by user/.test(h.message)), 'port decision must be recorded on the VM');
    log('ok: port conflict asks the user for a port, patches saved values, and re-runs to success');
  }, { keepHolder: true });

  // 6b. same conflict, but the user explicitly chooses to keep the port and
  // stop the displayed holder. No confirmation -> no kill, no prompt clearing.
  fs.writeFileSync(holderMarker, '');
  await scenario(project, 'port', 'failed', async (ev, res) => {
    const holders = res.portPrompt.holders;
    await assert.rejects(() => installer.clearPort(project, 'vm1', 'testsoft', holders, { confirmed: false }), /Explicit confirmation/);
    assert(fs.existsSync(holderMarker), 'no process may be stopped without explicit confirmation');
    // A recycled/different PID must never be stopped after the prompt was shown.
    await assert.rejects(() => installer.clearPort(project, 'vm1', 'testsoft', [{ ...holders[0], pid: 9999 }], { confirmed: true }), /changed since KubeForge asked/);
    assert(fs.existsSync(holderMarker), 'a stale PID must not clear the holder');
    // If the holder disappeared before confirmation, nothing is killed.
    fs.rmSync(holderMarker, { force: true });
    const free = await installer.clearPort(project, 'vm1', 'testsoft', holders, { confirmed: true });
    assert.strictEqual(free.portPrompt, null);
    assert.strictEqual(free.portsCleared.length, 0, 'no process was stopped');
  }, { keepHolder: true });
  // The previous check cleared the prompt without stopping a process; prepare
  // again so the real takeover path has a fresh prompt.
  execSync(`rm -rf /opt/kubeforge/testsoft /tmp/kf-e2e-marker-* ${holderMarker}`);
  fs.writeFileSync(holderMarker, '');
  await installer.prepare(project, 'vm1', 'testsoft', { mode: 'port', password: 'S3cretPassw0rd!' });
  const failed = await installer.run(project, 'vm1', 'testsoft', () => {});
  assert.strictEqual(failed.state, 'failed');
  assert(failed.portPrompt?.holders?.length === 1);
  const taken = await installer.clearPort(project, 'vm1', 'testsoft', failed.portPrompt.holders, { confirmed: true });
  assert.strictEqual(taken.portPrompt, null);
  assert.strictEqual(taken.portsCleared[0].pid, 4242);
  assert.strictEqual(taken.portDecision.mode, 'takeover');
  assert(!fs.existsSync(holderMarker), 'the confirmed holder must be removed by the user-authorized stop');
  const afterTakeover = await installer.details(project, 'vm1', 'testsoft', {});
  const stopped = afterTakeover.history.find((h) => h.type === 'fix_applied' && /keep the configured port/i.test(h.message));
  assert(stopped?.commands?.some((c) => (typeof c === 'string' ? c : c?.command) === 'kill -TERM 4242'), 'exact stop command must be recorded on the VM');
  assert(afterTakeover.solution?.fix?.commands?.some((c) => c.command === 'kill -TERM 4242'), 'solution.json must show the exact command KubeForge ran');
  const completed = await installer.run(project, 'vm1', 'testsoft', () => {});
  assert.strictEqual(completed.state, 'completed', completed.message);
  const done = await installer.details(project, 'vm1', 'testsoft', {});
  assert.strictEqual(done.values.port, 8085, 'the user chose to keep the port');
  assert.strictEqual(done.meta.portPrompt, null);
  log('ok: user-authorized takeover stops the exact PID, records commands, and re-runs on the same port');

  // 7. overview lists what is installed + listening ports check
  const ov = await installer.overview(project, 'vm1');
  assert(ov.some((o) => o.software === 'testsoft' && o.meta.state === 'completed'));
  log('\nok: overview lists installations from the VM');

  // 8. a saved "running" state needs an explicit restart, and the restart is recorded on the VM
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
