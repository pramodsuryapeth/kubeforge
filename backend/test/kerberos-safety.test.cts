const test = require('node:test');
const assert = require('node:assert/strict');
const { mock } = require('node:test');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

// Stub the same two I/O edges as the harness test: safety logic is real,
// only AI retrieval and live evidence collection are replaced. ESM `.ts`
// modules require node:test module mocking; require.cache cannot replace them.
let diagnoseImpl = async () => ({});
const outcomeCalls = [];
let harness;
const aiClientPath = pathToFileURL(path.resolve(__dirname, '../src/services/aiClient.ts')).href;
const evidencePath = pathToFileURL(path.resolve(__dirname, '../src/services/evidenceEngine.ts')).href;
const harnessPath = pathToFileURL(path.resolve(__dirname, '../src/services/repairHarness.ts')).href;

mock.module(aiClientPath, {
  defaultExport: {
    diagnose: async (...args) => diagnoseImpl(...args),
    reportOutcome: async (payload) => { outcomeCalls.push(payload); return true; },
    suggestProbes: async () => [],
  },
  namedExports: {
    diagnose: async (...args) => diagnoseImpl(...args),
    reportOutcome: async (payload) => { outcomeCalls.push(payload); return true; },
    suggestProbes: async () => [],
  },
});
mock.module(evidencePath, {
  namedExports: { collectDynamicEvidence: async () => [] },
  defaultExport: { collectDynamicEvidence: async () => [], collectEvidence: async () => [] },
});

test.before(async () => {
  harness = await import(harnessPath);
});

const diagnosis = (overrides = {}) => ({
  root_cause: 'AD DS deployment module is unavailable',
  explanation: 'Matched a known DC playbook',
  remediation_plan: [{ action: 'install_feature', description: 'Install AD DS', command: 'Install-WindowsFeature AD-Domain-Services', rollback: null }],
  confidence: 0.91,
  risk_level: 'low',
  matched_id: 'kerberos-dc-ad-module-missing',
  ...overrides,
});

const dcFailure = {
  os: 'windows',
  vmName: 'dc01',
  issue: {
    issueKey: 'kerberos-dc-ad-module-missing',
    description: 'Import-Module ADDSDeployment failed on the domain controller',
    output: 'the specified module was not loaded',
  },
};

function project(autoApproveRisky = false) {
  return {
    vms: [{ name: 'dc01', os: 'windows', repairHistory: [] }],
    discovery: {},
    autoApproveRisky,
  };
}

test('a high-risk DC fix pauses for approval even when the diagnosis is confident', async () => {
  diagnoseImpl = async (payload) => {
    assert.equal(payload.os, 'windows');
    assert.equal(payload.suggestedIssueKey, 'kerberos-dc-ad-module-missing');
    return diagnosis({ risk_level: 'high' });
  };
  let applied = 0;
  const result = await harness.prepareFix({
    ...dcFailure,
    project: project(),
    applyFix: async () => { applied += 1; return [{ command: 'Install-WindowsFeature AD-Domain-Services', success: true }]; },
  });
  assert.equal(result.status, 'awaiting_approval');
  assert.equal(applied, 0);
  assert.match(result.reason, /risk_level=high/);
});

test('a destructive DC command is blocked even if AI labels it low risk', async () => {
  diagnoseImpl = async () => diagnosis({
    risk_level: 'low',
    remediation_plan: [{ action: 'reboot_host', description: 'Restart the DC', command: 'Restart-Computer -Force', rollback: null }],
  });
  let applied = 0;
  const result = await harness.prepareFix({
    ...dcFailure,
    project: project(),
    applyFix: async () => { applied += 1; return []; },
  });
  assert.equal(result.status, 'awaiting_approval');
  assert.equal(applied, 0);
});

test('a destructive DC command stays blocked even with explicit auto-approval', async () => {
  diagnoseImpl = async () => diagnosis({
    risk_level: 'low',
    remediation_plan: [{ action: 'reboot_host', description: 'Restart the DC', command: 'Restart-Computer -Force', rollback: null }],
  });
  let applied = 0;
  const result = await harness.prepareFix({
    ...dcFailure,
    project: project(true),
    autoApproveRisky: true,
    applyFix: async () => { applied += 1; return []; },
  });
  assert.equal(result.status, 'awaiting_approval');
  assert.equal(applied, 0);
  assert.match(result.reason, /destructive actions always require approval/i);
  assert.deepEqual(result.commands, ['Restart-Computer -Force']);
});

test('explicit auto-approval still uses the harness and records only verified fixes', async () => {
  outcomeCalls.length = 0;
  diagnoseImpl = async () => diagnosis({ risk_level: 'high' });
  const approved = project(true);
  let verifies = 0;
  const result = await harness.runRepairLoop({
    ...dcFailure,
    project: approved,
    autoApproveRisky: true,
    maxAttempts: 1,
    applyFix: async () => [{ command: 'Install-WindowsFeature AD-Domain-Services', success: true, exitCode: 0 }],
    verify: async () => { verifies += 1; return { success: true }; },
  });
  assert.equal(result.status, 'success');
  assert.equal(verifies, 1);
  assert.deepEqual(outcomeCalls.map(({ matchedId, success }) => ({ matchedId, success })), [
    { matchedId: 'kerberos-dc-ad-module-missing', success: true },
  ]);
  assert.deepEqual(outcomeCalls[0].case.commands, ['Install-WindowsFeature AD-Domain-Services']);
  assert.ok(!('stdout' in outcomeCalls[0].case));
  assert.equal(approved.vms[0].repairHistory.length, 1);
  assert.equal(approved.vms[0].repairHistory[0].commands[0].command, 'Install-WindowsFeature AD-Domain-Services');
});
