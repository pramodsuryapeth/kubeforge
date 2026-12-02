const test = require('node:test');
const assert = require('node:assert/strict');

let diagnoseImpl = async () => ({});
let probeImpl = async () => [];
const aiClientPath = require.resolve('../src/services/aiClient');
require.cache[aiClientPath] = {
  id: aiClientPath,
  filename: aiClientPath,
  loaded: true,
  exports: {
    diagnose: async (...args) => diagnoseImpl(...args),
    suggestProbes: async (...args) => probeImpl(...args),
    reportOutcome: async () => true,
  },
};
const evidencePath = require.resolve('../src/services/evidenceEngine');
require.cache[evidencePath] = {
  id: evidencePath,
  filename: evidencePath,
  loaded: true,
  exports: { collectDynamicEvidence: async () => [] },
};

const harness = require('../src/services/repairHarness');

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
  const plan = [{ action: 'restart_service', description: 'risky', command: 'systemctl restart nginx', destructive: true }];
  assert.equal(require('../src/services/safetyEngine').evaluateSafety({
    remediation_plan: plan,
    confidence: 0.95,
    matched_id: 'x',
    risk_level: 'low',
  }).classification, 'RISKY');
  assert.equal(require('../src/services/safetyEngine').isHardBlocked({ remediation_plan: plan }), true);
});
