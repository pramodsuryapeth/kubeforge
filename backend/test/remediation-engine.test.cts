const test = require('node:test');
const assert = require('node:assert/strict');
const { mock } = require('node:test');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const state = { calls: [], results: [], credential: { username: 'root', authType: 'password', secret: 's' }, error: null };
const ssh = {
  withConnection: async (vm, credential, run) => { if (state.error) throw state.error; return run({ vm, credential }); },
  exec: async (conn, command, options) => { state.calls.push({ command, options }); return state.results.shift() || { stdout: '', stderr: '', code: 0 }; },
};
mock.module(pathToFileURL(path.resolve(__dirname, '../src/services/sshClient.ts')).href, { defaultExport: ssh, namedExports: ssh });
const vault = { getCredential: async () => state.credential };
mock.module(pathToFileURL(path.resolve(__dirname, '../src/services/cryptoVault.ts')).href, { defaultExport: vault, namedExports: vault });

const { applyRemediation } = require('../src/services/remediationEngine.ts');
const vm = { name: 'web-01', os: 'linux', credentialRef: 'cred' };
const issue = { key: 'swap-enabled', vmName: 'web-01', description: 'swap' };

test.beforeEach(() => { state.calls = []; state.results = []; state.credential = { username: 'root', authType: 'password', secret: 's' }; state.error = null; });

test('missing VM and missing credential are rejected', async () => {
  await assert.rejects(() => applyRemediation(issue, { remediation_plan: [] }, { vms: [] }), /not found/);
  state.credential = null;
  await assert.rejects(() => applyRemediation(issue, { remediation_plan: [] }, { vms: [vm] }), /No credential registered/);
});

test('no executable steps returns manual action', async () => {
  const [entry] = await applyRemediation(issue, { remediation_plan: [{ description: 'Resize' }] }, { vms: [vm] });
  assert.equal(entry.requiresManualAction, true); assert.equal(entry.success, false); assert.equal(state.calls.length, 0);
});

test('runs ordered sudo commands with rollback and stops on first failure', async () => {
  state.results = [{ stdout: 'a', stderr: '', code: 0 }, { stdout: '', stderr: 'no', code: 1 }];
  const plan = [{ action: 'a', description: 'A', command: 'cmd-a', rollback: 'undo-a' }, { description: 'B', command: 'cmd-b' }, { description: 'C', command: 'cmd-c' }];
  const entries = await applyRemediation(issue, { remediation_plan: plan }, { vms: [vm] });
  assert.deepEqual(state.calls.map((c) => c.command), ['cmd-a', 'cmd-b']);
  assert.equal(state.calls[0].options.sudo, true); assert.equal(state.calls[0].options.password, 's');
  assert.equal(entries.length, 2); assert.equal(entries[0].success, true); assert.equal(entries[0].rollbackCommand, 'undo-a'); assert.equal(entries[1].success, false);
});
