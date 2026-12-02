const test = require('node:test');
const assert = require('node:assert/strict');
const { mock } = require('node:test');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let diagnoseImpl = async () => ({});
let probeImpl = async () => [];
let harness;

const aiClientPath = pathToFileURL(path.resolve(__dirname, '../src/services/aiClient.ts')).href;
const evidencePath = pathToFileURL(path.resolve(__dirname, '../src/services/evidenceEngine.ts')).href;
const harnessPath = pathToFileURL(path.resolve(__dirname, '../src/services/repairHarness.ts')).href;

const project = { vms: [{ name: 'vm1', os: 'linux' }], discovery: {}, desiredState: {} };
const strong = {
  root_cause: 'Swap is enabled',
  explanation: 'Matched a known pattern',
  remediation_plan: [{ action: 'disable_swap', description: 'Disable swap', command: 'swapoff -a' }],
  confidence: 0.91,
  risk_level: 'low',
  matched_id: 'swap-enabled',
};

function reset(diagnose = async () => strong, probes = async () => []) {
  diagnoseImpl = diagnose;
  probeImpl = probes;
}

// ESM `.ts` app modules cannot be replaced through require.cache. Register once.
mock.module(aiClientPath, {
  defaultExport: {
    diagnose: async (...args) => diagnoseImpl(...args),
    suggestProbes: async (...args) => probeImpl(...args),
    reportOutcome: async () => true,
  },
  namedExports: {
    diagnose: async (...args) => diagnoseImpl(...args),
    suggestProbes: async (...args) => probeImpl(...args),
    reportOutcome: async () => true,
  },
});
mock.module(evidencePath, {
  namedExports: { collectDynamicEvidence: async () => [] },
  defaultExport: { collectDynamicEvidence: async () => [], collectEvidence: async () => [] },
});

test.before(async () => {
  harness = await import(harnessPath);
});

test('failed exit_code cannot be normalised as success', async () => {
  reset();
  const result = await harness.prepareFix({
    project,
    vmName: 'vm1',
    issue: { key: 'swap-enabled', description: 'swap check failed' },
    applyFix: async () => [{ command: 'swapoff -a', success: 'true', exit_code: '1' }],
  });
  assert.equal(result.status, 'fix_failed');
  assert.equal(result.entries[0].success, false);
});

test('adaptive probe round is best-effort and keeps initial diagnosis', async () => {
  let calls = 0;
  reset(async () => {
    calls += 1;
    if (calls === 1) return { ...strong, confidence: 0.4 };
    throw new Error('AI retry unavailable');
  }, async () => ['ss -ltnp']);

  const result = await harness.diagnoseFailure({
    project,
    vmName: 'vm1',
    issue: { key: 'swap-enabled', description: 'swap check failed' },
  });

  assert.equal(result.status, 'diagnosed');
  assert.equal(result.diagnosis.matched_id, 'swap-enabled');
  assert.equal(calls, 2);
});

test('verified cases omit commands containing credential-like material', () => {
  const verified = harness.buildVerifiedCase(project, 'vm1', {
    diagnosis: { matched_id: 'swap-enabled', root_cause: 'Swap is enabled', risk_level: 'low' },
    entries: [
      { command: 'systemctl restart nginx TOKEN=abcdef', success: true, exitCode: 0 },
      { command: 'swapoff -a', success: true, exitCode: 0 },
    ],
  });
  assert.deepEqual(verified.commands, ['swapoff -a']);
});

test('explicitly destructive playbook steps cannot auto-apply', () => {
  const safety = require('../src/services/safetyEngine.ts');
  const plan = [{ action: 'restart_service', description: 'risky', command: 'systemctl restart nginx', destructive: true }];
  assert.equal(safety.evaluateSafety({
    remediation_plan: plan,
    confidence: 0.95,
    matched_id: 'x',
    risk_level: 'low',
  }).classification, 'RISKY');
  assert.equal(safety.isHardBlocked({ remediation_plan: plan }), true);
});
