const test = require('node:test');
const assert = require('node:assert/strict');

const { evaluateSafety, MIN_AUTO_CONFIDENCE } = require('../src/services/safetyEngine.ts');

const confidentLowRisk = {
  matched_id: 'swap-enabled',
  confidence: 0.91,
  risk_level: 'low',
  remediation_plan: [{ action: 'disable_swap', description: 'Disable swap', command: 'swapoff -a', rollback: 'swapon -a' }],
};

test('safety auto-applies a confident, reversible low-risk fix', () => {
  assert.deepEqual(evaluateSafety(confidentLowRisk), {
    classification: 'SAFE',
    reason: 'Low-risk, reversible change with a confident known match',
  });
});

test('safety auto-applies a confident medium-risk fix with its command shown', () => {
  assert.deepEqual(evaluateSafety({ ...confidentLowRisk, risk_level: 'medium' }), {
    classification: 'SAFE',
    reason: 'Medium-risk fix auto-approved by policy; command shown before execution',
  });
});

test('safety pauses a high-risk fix for human approval', () => {
  const result = evaluateSafety({ ...confidentLowRisk, risk_level: 'high' });
  assert.equal(result.classification, 'RISKY');
  assert.match(result.reason, /risk_level=high/);
});

test('safety pauses a weak diagnosis even when the entry is low risk', () => {
  const result = evaluateSafety({ ...confidentLowRisk, confidence: MIN_AUTO_CONFIDENCE - 0.01 });
  assert.equal(result.classification, 'RISKY');
  assert.match(result.reason, /below the/);
});

test('safety pauses hard-blocked actions regardless of AI risk level', () => {
  const result = evaluateSafety({
    ...confidentLowRisk,
    remediation_plan: [{ action: 'wipe_etcd', command: 'kubeadm reset -f' }],
  });
  assert.equal(result.classification, 'RISKY');
  assert.match(result.reason, /destructive\/irreversible/);
});

test('safety pauses destructive shell patterns', () => {
  const result = evaluateSafety({
    ...confidentLowRisk,
    remediation_plan: [{ action: 'cleanup', command: 'rm -rf /var/lib/etcd && mkfs.ext4 /dev/sda' }],
  });
  assert.equal(result.classification, 'RISKY');
  assert.match(result.reason, /destructive pattern/);
});

test('safety never auto-applies a manual-review-only plan', () => {
  const result = evaluateSafety({
    ...confidentLowRisk,
    remediation_plan: [{ action: 'manual_review', description: 'Resize the VM', command: null }],
  });
  assert.equal(result.classification, 'RISKY');
  assert.match(result.reason, /No executable command/);
});

test('aiClient sends canonical issue metadata and normalises the response', async () => {
  const originalFetch = global.fetch;
  let sent;
  global.fetch = async (url, options) => {
    sent = { url, options, body: JSON.parse(options.body) };
    return {
      ok: true,
      json: async () => ({
        root_cause: 'Port conflict',
        explanation: 'Matched a known signature',
        remediation_plan: [{ action: 'manual_review', description: 'Pick another port', command: null }],
        confidence: 5,
        risk_level: 'catastrophic',
        matched_knowledge: ['Configured port is already used'],
        matched_id: 'inst-port-in-use',
      }),
    };
  };

  try {
    const aiClient = require('../src/services/aiClient.ts');
    const result = await aiClient.diagnose({
      vmName: 'web-01',
      os: 'linux',
      issue: { key: 'inst-port-in-use', label: 'Port in use', description: 'port conflict', severity: 'high' },
      evidence: [{ command: 'install.sh', stdout: '', stderr: 'address already in use', exit_code: 1 }],
      signatures: ['address already in use'],
      suggestedIssueKey: 'inst-port-in-use',
    });

    assert.equal(sent.url, `${aiClient.AI_SERVICE_URL}/diagnose`);
    assert.equal(sent.body.issue_key, 'inst-port-in-use');
    assert.equal(sent.body.issue_label, 'Port in use');
    assert.equal(sent.body.severity, 'high');
    assert.equal(sent.body.suggested_issue_key, 'inst-port-in-use');
    assert.deepEqual(sent.body.failure_signatures, ['address already in use']);
    assert.match(sent.body.failure_info, /check inst-port-in-use/);
    assert.equal(sent.body.evidence.length, 1);
    assert.equal(result.confidence, 1);
    assert.equal(result.risk_level, 'high');
    assert.deepEqual(result.matched_ids, []);
    assert.equal(result.remediation_plan[0].command, null);
  } finally {
    global.fetch = originalFetch;
  }
});

test('aiClient preserves bounded high-level reasoning without trusting extra fields', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      root_cause: 'Swap is enabled',
      explanation: 'Matched a known signature',
      remediation_plan: [{ action: 'disable_swap', description: 'Disable swap', command: 'swapoff -a' }],
      confidence: 0.74,
      risk_level: 'low',
      matched_knowledge: ['Swap is enabled'],
      matched_id: 'swap-enabled',
      reasoning: {
        mode: 'bounded-high-level',
        selected: 'swap-enabled',
        hypotheses: [{
          id: 'swap-enabled', title: 'Swap is enabled', score: 0.88,
          risk_level: 'low', status: 'selected', support: ['exact issue-key match'],
        }],
        evidence_gaps: ['No exact error signature'],
        checks: ['Safety Engine re-checks the command'],
        trace: 'Compared 1 hypothesis and selected swap-enabled.',
        needs_more_evidence: true,
        confidence_adjustment: -0.08,
        model_review: { preferred: null, notes: '', accepted: false },
        commands: ['rm -rf /'],
      },
    }),
  });

  try {
    const aiClient = require('../src/services/aiClient.ts');
    const result = await aiClient.diagnose({
      vmName: 'node-01',
      os: 'linux',
      issue: { key: 'swap-enabled', label: 'Swap disabled', description: 'swap check failed' },
      evidence: [{ command: 'free -h', stdout: 'Swap: 1 0 1', stderr: '', exit_code: 0 }],
    });
    assert.equal(result.reasoning.mode, 'bounded-high-level');
    assert.equal(result.reasoning.selected, 'swap-enabled');
    assert.equal(result.reasoning.hypotheses.length, 1);
    assert.equal(result.reasoning.confidence_adjustment, -0.08);
    assert.equal(result.reasoning.needs_more_evidence, true);
    assert.equal(result.reasoning.commands, undefined);
  } finally {
    global.fetch = originalFetch;
  }
});

test('aiClient outcome reporting is non-fatal when feedback fails', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => { throw new Error('network down'); };
  try {
    const aiClient = require('../src/services/aiClient.ts');
    assert.equal(await aiClient.reportOutcome({ matchedId: 'swap-enabled', success: true }), false);
    assert.equal(await aiClient.reportOutcome({ matchedId: null, success: true }), false);
  } finally {
    global.fetch = originalFetch;
  }
});
