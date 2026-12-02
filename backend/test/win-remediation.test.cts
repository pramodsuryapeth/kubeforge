const test = require('node:test');
const assert = require('node:assert/strict');
const { mock } = require('node:test');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const winState = { calls: [], results: [], error: null, vm: null };
const winrm = { withWinVm: async (vm, run) => { winState.vm = vm; if (winState.error) throw winState.error; return run({ ps: async (command) => { winState.calls.push(command); return winState.results.shift() || { code: 0, stdout: `ran:${command}`, stderr: '' }; } }); } };
mock.module(pathToFileURL(path.resolve(__dirname, '../src/install/winrm.ts')).href, { defaultExport: winrm, namedExports: winrm });

const { applyWindowsRemediation, fill } = require('../src/services/winRemediationEngine.ts');

const vm = { name: 'win-01', ip: '10.0.0.20', os: 'windows', credentialRef: 'win-cred' };
const issue = (o = {}) => ({ key: 'win-service-not-running', vmName: 'win-01', description: 'RKE2 not running', root: 'C:\\ProgramData\\KubeForge\\rke2', task: 'KubeForge-rke2', ...o });
const step = (o = {}) => ({ action: 'start_service', description: 'Start service', command: 'Start-Service rke2', ...o });

test.beforeEach(() => { winState.calls = []; winState.results = []; winState.error = null; winState.vm = null; });

test('fill substitutes {{ROOT}}/{{TASK}} and tolerates missing values', () => {
  assert.equal(fill('Copy {{ROOT}} {{TASK}}', issue()), 'Copy C:\\ProgramData\\KubeForge\\rke2 KubeForge-rke2');
  assert.equal(fill(null, issue()), '');
});

test('missing VM is rejected before WinRM', async () => {
  await assert.rejects(() => applyWindowsRemediation(issue({ vmName: 'ghost' }), { remediation_plan: [step()] }, { vms: [vm] }), /not found/);
  assert.equal(winState.calls.length, 0);
});

test('no executable steps becomes manual action', async () => {
  const [entry] = await applyWindowsRemediation(issue(), { remediation_plan: [{ description: 'Resize VM' }] }, { vms: [vm] });
  assert.equal(entry.requiresManualAction, true); assert.equal(entry.success, false); assert.equal(entry.command, null); assert.match(entry.note, /Resize VM/); assert.equal(winState.calls.length, 0);
});

test('ordered steps, placeholders, clipping, rollback, stop on first failure', async () => {
  winState.results = [{ code: 0, stdout: 'x'.repeat(5000), stderr: 'y'.repeat(5000) }, { code: 1, stdout: '', stderr: 'denied' }];
  const plan = [step({ command: 'Set-Content {{ROOT}}\\state -Value started' }), step({ description: 'Two', command: 'Step-Two', rollback: 'Undo' }), step({ description: 'Three', command: 'Step-Three' })];
  const entries = await applyWindowsRemediation(issue(), { remediation_plan: plan }, { vms: [vm] });
  assert.deepEqual(winState.calls, ['Set-Content C:\\ProgramData\\KubeForge\\rke2\\state -Value started', 'Step-Two']);
  assert.equal(entries.length, 2); assert.equal(entries[0].stdout.length, 4000); assert.equal(entries[0].stderr.length, 4000); assert.equal(entries[1].success, false); assert.equal(entries[1].rollbackCommand, 'Undo');
});

test('WinRM transport error propagates', async () => {
  winState.error = new Error('WinRM refused');
  await assert.rejects(() => applyWindowsRemediation(issue(), { remediation_plan: [step()] }, { vms: [vm] }), /WinRM refused/);
});
