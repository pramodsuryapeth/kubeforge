const test = require('node:test');
const assert = require('node:assert/strict');
const { mock } = require('node:test');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.resolve(__dirname, '..');
const sshState = {
  calls: [], error: null,
  exec: async (conn, command) => ({ stdout: `out:${command}`, stderr: '', code: 0 }),
};
const winState = { calls: [], error: null, ps: async (command) => ({ stdout: `ps:${command}`, stderr: '', code: 0 }) };
const vaultState = { credential: { username: 'root', authType: 'password', secret: 's' }, error: null, refs: [] };

function stub(rel, exports) {
  const p = pathToFileURL(path.resolve(root, rel)).href;
  const namedExports = Object.fromEntries(Object.entries(exports).filter(([key]) => key !== 'default'));
  mock.module(p, { namedExports, defaultExport: exports.default ?? exports });
}

const ssh = {
  withConnection: async (vm, credential, run) => { if (sshState.error) throw sshState.error; return run({ vm, credential }); },
  exec: async (conn, command) => { sshState.calls.push(command); return sshState.exec(conn, command); },
};
stub('src/services/sshClient.ts', { ...ssh, default: ssh });
stub('src/install/winrm.ts', {
  withWinVm: async (vm, run) => {
    if (winState.error) throw winState.error;
    return run({ ps: async (command) => { winState.calls.push(command); return winState.ps(command); } });
  },
});
stub('src/services/cryptoVault.ts', {
  getCredential: async (ref) => { vaultState.refs.push(ref); if (vaultState.error) throw vaultState.error; return vaultState.credential; },
});

const evidence = require('../src/services/evidenceEngine.ts');
const { selectProbes } = require('../src/services/evidenceCatalog.ts');

const project = (overrides = {}) => ({
  vms: [{ name: 'web-01', ip: '10.0.0.10', os: 'linux', credentialRef: 'linux-cred' }],
  ...overrides,
});

test.beforeEach(() => {
  sshState.calls = []; sshState.error = null; sshState.exec = async (conn, command) => ({ stdout: `out:${command}`, stderr: '', code: 0 });
  winState.calls = []; winState.error = null; winState.ps = async (command) => ({ stdout: `ps:${command}`, stderr: '', code: 0 });
  vaultState.credential = { username: 'root', authType: 'password', secret: 's' }; vaultState.error = null; vaultState.refs = [];
});

test('collectDynamicEvidence returns nothing for blank commands and never opens a session', async () => {
  assert.deepEqual(await evidence.collectDynamicEvidence({ project: project(), vmName: 'web-01', commands: [] }), []);
  assert.deepEqual(await evidence.collectDynamicEvidence({ project: project(), vmName: 'web-01', commands: ['', null, undefined] }), []);
  assert.equal(sshState.calls.length, 0); assert.equal(winState.calls.length, 0);
});

test('collectDynamicEvidence deduplicates, caps at eight, clips output, and normalises exit codes', async () => {
  sshState.exec = async () => ({ stdout: 'x'.repeat(5000), stderr: 'y'.repeat(5000), code: 'not-a-number' });
  const commands = ['a', 'a', 'b', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'];
  const items = await evidence.collectDynamicEvidence({ project: project(), vmName: 'web-01', commands });
  assert.deepEqual(sshState.calls, ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
  assert.equal(items.length, 8);
  assert.equal(items[0].stdout.length, 4000); assert.equal(items[0].stderr.length, 4000); assert.equal(items[0].exit_code, 1);
});

test('numeric string exit codes are normalised', async () => {
  sshState.exec = async () => ({ stdout: '', stderr: '', code: '3' });
  const items = await evidence.collectDynamicEvidence({ project: project(), vmName: 'web-01', commands: ['x'] });
  assert.equal(items[0].exit_code, 3);
});

test('missing VM and missing credential are evidence, not exceptions', async () => {
  const missingVm = await evidence.collectDynamicEvidence({ project: { vms: [] }, vmName: 'ghost', commands: ['uptime'] });
  assert.match(missingVm[0].stderr, /VM "ghost" not found/); assert.equal(missingVm[0].exit_code, 1);

  vaultState.credential = null;
  const noCred = await evidence.collectDynamicEvidence({ project: project(), vmName: 'web-01', commands: ['uptime'] });
  assert.match(noCred[0].stderr, /No credential registered for "linux-cred"/); assert.equal(sshState.calls.length, 0);
});

test('transport errors are returned as one evidence item', async () => {
  sshState.error = new Error('connection reset');
  const items = await evidence.collectDynamicEvidence({ project: project(), vmName: 'web-01', commands: ['uptime'] });
  assert.equal(items.length, 1); assert.match(items[0].stderr, /connection reset/); assert.equal(items[0].exit_code, 1);
});

test('Windows evidence uses WinRM, normalises stderr, and reports transport failure', async () => {
  const winProject = { vms: [{ name: 'win-01', os: 'windows', credentialRef: 'win-cred' }] };
  const items = await evidence.collectDynamicEvidence({ project: winProject, vmName: 'win-01', commands: ['Get-Service rke2'] });
  assert.deepEqual(winState.calls, ['Get-Service rke2']); assert.equal(items[0].stdout, 'ps:Get-Service rke2'); assert.equal(items[0].stderr, ''); assert.equal(sshState.calls.length, 0);

  winState.error = new Error('WinRM refused');
  const failed = await evidence.collectDynamicEvidence({ project: winProject, vmName: 'win-01', commands: ['Get-Service rke2'] });
  assert.match(failed[0].stderr, /WinRM refused/); assert.equal(failed[0].exit_code, 1);
});

test('apt failures probe repository sources before generic install health', () => {
  const probes = selectProbes({
    investigation: {
      key: 'inst-apt-cdrom-source',
      label: 'Stale apt cdrom repository source',
      signatures: ['/cdrom/dists/jammy/Release (2: No such file or directory)'],
    },
    issue: {},
    context: { stage: 'install' },
    evidence: [],
    limit: 2,
  });
  assert(probes[0].includes('/etc/apt/sources.list'), JSON.stringify(probes));
  assert(!probes.some((command) => command.includes('systemctl --failed')), 'apt source probe must outrank generic systemd health');

  const rpm = selectProbes({
    investigation: { key: 'inst-rpm-metadata' }, issue: {}, context: { stage: 'install' }, evidence: [], limit: 2,
  });
  assert(!rpm.some((command) => command.includes('/etc/apt')), JSON.stringify(rpm));
});

test('collectEvidence combines check, extra probes, desired-state commands once, and falls back safely', async () => {
  const items = await evidence.collectEvidence(
    { key: 'swap-enabled', vmName: 'web-01' },
    project({ desiredState: { evidenceCommands: ['swapon --show', 'custom --check'] } }),
  );
  const check = { key: 'swap-enabled', evidenceCommand: 'free -h' };
  assert.ok(sshState.calls.includes('free -h'));
  assert.ok(sshState.calls.includes('swapon --show')); assert.ok(sshState.calls.includes('custom --check'));
  assert.equal(new Set(sshState.calls).size, sshState.calls.length); assert.equal(items.length, sshState.calls.length); assert.ok(check.key);

  const fallback = await evidence.collectEvidence({ key: 'unknown-check', vmName: 'web-01' }, project());
  assert.equal(fallback[0].command, 'echo "no diagnostic command registered for this check"');
});
