const test = require('node:test');
const assert = require('node:assert/strict');

process.env.AI_SERVICE_URL = 'http://ai.test';
process.env.AI_ADMIN_TOKEN = 'node-admin-token';

const aiClient = require('../src/services/aiClient.ts');
const harness = require('../src/services/repairHarness.ts');

const originalFetch = global.fetch;

function withFetch(handler, run) {
  const calls = [];
  global.fetch = async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body || '{}') });
    return handler(url, options);
  };
  return Promise.resolve(run(calls)).finally(() => { global.fetch = originalFetch; });
}

const okResponse = {
  ok: true,
  json: async () => ({ status: 'ok', id: 'dyn-test' }),
  text: async () => '',
};

const verifiedCase = {
  signature: 'dynamic marker 4471',
  failure: 'service did not start',
  rootCause: 'stale state',
  riskLevel: 'medium',
  context: { os: 'linux', stage: 'install' },
  commands: ['systemctl restart demo'],
};

test('a verified fix with no KB match is still reported as a case', async () => {
  await withFetch(() => okResponse, async (calls) => {
    const recorded = await aiClient.reportOutcome({ matchedId: null, success: true, case: verifiedCase });
    assert.equal(recorded, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `${aiClient.AI_SERVICE_URL}/cases`);
    assert.equal(calls[0].body.matched_id, null);
    assert.equal(calls[0].options.headers['X-Admin-Token'], 'node-admin-token');
  });
});

test('outcome reporting keeps feedback and case promotion separate', async () => {
  await withFetch(() => okResponse, async (calls) => {
    await aiClient.reportOutcome({ matchedId: 'swap-enabled', success: false, case: verifiedCase });
    assert.deepEqual(calls.map((call) => call.url), [
      `${aiClient.AI_SERVICE_URL}/feedback`,
      `${aiClient.AI_SERVICE_URL}/cases`,
    ]);
    assert.equal(calls[0].body.matched_id, 'swap-enabled');
    assert.equal(calls[1].body.success, false);
  });
});

test('dynamic knowledge helpers use the admin token and exact routes', async () => {
  await withFetch(() => okResponse, async (calls) => {
    assert.ok(await aiClient.listDynamicKnowledge());
    assert.ok(await aiClient.approveDynamicKnowledge('dyn-abc', 'Admin User'));
    assert.ok(await aiClient.rejectDynamicKnowledge('dyn-abc', 'duplicate'));
    assert.ok(await aiClient.reportDynamicOutcome('dyn-abc', false));

    assert.deepEqual(calls.map((call) => [call.options.method, new URL(call.url).pathname]), [
      ['GET', '/dynamic-kb'],
      ['POST', '/dynamic-kb/dyn-abc/approve'],
      ['POST', '/dynamic-kb/dyn-abc/reject'],
      ['POST', '/dynamic-kb/outcomes'],
    ]);
    assert.deepEqual(calls[1].body, { approved_by: 'Admin User' });
    assert.deepEqual(calls[2].body, { reason: 'duplicate' });
    assert.deepEqual(calls[3].body, { id: 'dyn-abc', success: false });
    for (const call of calls) {
      assert.equal(call.options.headers['X-Admin-Token'], 'node-admin-token');
    }
  });
});

test('teacher proposal helpers use the admin token and inert intake routes', async () => {
  await withFetch(() => okResponse, async (calls) => {
    assert.ok(await aiClient.listTeacherProposals());
    assert.ok(await aiClient.proposeTeacherProposal({
      signature: 'teacher marker 7781',
      failure: 'service did not start',
      root_cause: 'stale state',
      risk_level: 'medium',
      context: { os: 'linux', stage: 'install' },
      commands: ['systemctl restart kubelet'],
      model: 'teacher-large-v1',
      notes: 'from an external model',
    }));
    assert.ok(await aiClient.promoteTeacherProposal('tea-abc', 'Operator'));
    assert.ok(await aiClient.rejectTeacherProposal('tea-abc', 'duplicate'));

    assert.deepEqual(calls.map((call) => [call.options.method, new URL(call.url).pathname]), [
      ['GET', '/teacher/proposals'],
      ['POST', '/teacher/proposals'],
      ['POST', '/teacher/proposals/tea-abc/promote'],
      ['POST', '/teacher/proposals/tea-abc/reject'],
    ]);
    assert.equal(calls[1].body.signature, 'teacher marker 7781');
    assert.deepEqual(calls[1].body.commands, ['systemctl restart kubelet']);
    assert.equal(calls[1].body.model, 'teacher-large-v1');
    assert.deepEqual(calls[2].body, { verified_by: 'Operator' });
    assert.deepEqual(calls[3].body, { reason: 'duplicate' });
    for (const call of calls) {
      assert.equal(call.options.headers['X-Admin-Token'], 'node-admin-token');
    }
  });
});

test('teacher proposal helper refuses empty signatures and commands without a request', async () => {
  await withFetch(() => okResponse, async (calls) => {
    assert.equal(await aiClient.proposeTeacherProposal({ signature: '', commands: ['systemctl restart kubelet'] }), null);
    assert.equal(await aiClient.proposeTeacherProposal({ signature: 'sig', commands: [] }), null);
    assert.equal(calls.length, 0);
  });
});

test('harness builds a case even when AI returned no matched id', async () => {
  const project = { vms: [{ name: 'vm1', os: 'linux' }], discovery: {}, desiredState: {} };
  const diagnosis = { root_cause: 'No static pattern matched', risk_level: 'medium' };
  const payload = harness.buildVerifiedCase(project, 'vm1', {
    issue: { key: 'unknown-failure', output: 'service did not start' },
    investigation: { signatures: ['service did not start'] },
    diagnosis,
    entries: [{ command: 'systemctl restart demo', success: true, exitCode: 0 }],
    stage: 'install:demo',
  });

  assert.ok(payload);
  assert.equal(payload.matched_id, null);
  assert.deepEqual(payload.commands, ['systemctl restart demo']);

  await withFetch(() => okResponse, async (calls) => {
    assert.equal(await harness.recordOutcome(diagnosis, true, { verifiedCase: payload }), true);
    assert.equal(calls.length, 1);
    assert.equal(new URL(calls[0].url).pathname, '/cases');
  });
});

test('AI failures stay non-fatal for learning and review calls', async () => {
  global.fetch = async () => { throw new Error('network down'); };
  try {
    assert.equal(await aiClient.reportOutcome({ matchedId: 'swap-enabled', success: true }), false);
    assert.equal(await aiClient.listDynamicKnowledge(), null);
    assert.equal(await aiClient.approveDynamicKnowledge('dyn-abc', 'Admin User'), null);
  } finally {
    global.fetch = originalFetch;
  }
});
